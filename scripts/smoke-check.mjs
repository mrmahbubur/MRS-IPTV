#!/usr/bin/env node
/**
 * Automated deployment / staging smoke check for M R S IPTV.
 * Usage:
 *   BASE_URL=https://your-app.onrender.com npm run smoke
 *   npm run smoke   # defaults to http://127.0.0.1:3000
 */
import assert from 'node:assert/strict';

const baseUrl = String(process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');

async function fetchJson(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { Accept: 'application/json', ...(init.headers || {}) },
    ...init,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  return { res, text, json };
}

async function run() {
  console.log(`[Smoke Check] Target: ${baseUrl}`);

  // 1. /api/health
  const health = await fetchJson('/api/health');
  assert.equal(health.res.status, 200, `/api/health expected 200, got ${health.res.status}`);
  assert.equal(health.json?.ok, true, '/api/health missing ok: true');
  assert.ok(health.json?.nodeVersion, '/api/health missing nodeVersion telemetry');
  assert.ok(health.json?.proxyTelemetry !== undefined, '/api/health missing proxyTelemetry');
  console.log(`  [PASS] /api/health (${health.json.platform}, node ${health.json.nodeVersion}, trustProxy=${health.json.trustProxy})`);

  // 2. /api/geo/my-country (coarse region only, never leaks raw IP)
  const geo = await fetchJson('/api/geo/my-country');
  assert.equal(geo.res.status, 200, `/api/geo/my-country expected 200, got ${geo.res.status}`);
  assert.ok(geo.json?.code, '/api/geo/my-country missing country code');
  assert.equal('ip' in (geo.json || {}), false, '/api/geo/my-country must never expose raw client IP');
  console.log(`  [PASS] /api/geo/my-country (code=${geo.json.code}, method=${geo.json.detectionMethod})`);

  // 3. /api/security/status (firewall & proxy telemetry)
  const sec = await fetchJson('/api/security/status');
  assert.equal(sec.res.status, 200, `/api/security/status expected 200, got ${sec.res.status}`);
  assert.equal(sec.json?.security?.firewallActive, true, '/api/security/status firewall not active');
  assert.ok(sec.json?.security?.proxyTelemetry, '/api/security/status missing proxyTelemetry');
  console.log(`  [PASS] /api/security/status (cloudflareMode=${sec.json.security.proxyTelemetry.cloudflareMode}, source=${sec.json.security.proxyTelemetry.resolvedSource})`);

  // 4. SSRF firewall enforcement on /api/proxy
  const ssrfTargets = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[0:0:0:0:0:ffff:7f00:1]/admin',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::1]:3000/api/health',
  ];
  for (const target of ssrfTargets) {
    const res = await fetch(`${baseUrl}/api/proxy?url=${encodeURIComponent(target)}`);
    assert.equal(res.status, 403, `Expected HTTP 403 for SSRF target ${target}, got ${res.status}`);
  }
  console.log(`  [PASS] SSRF guards blocked ${ssrfTargets.length}/${ssrfTargets.length} internal targets`);

  // 5. Public payment plans, receiving methods & PoW checkout challenge
  const plans = await fetchJson('/api/plans');
  assert.equal(plans.res.status, 200, '/api/plans expected 200');
  assert.ok(Array.isArray(plans.json?.plans) && plans.json.plans.length >= 4, '/api/plans missing plan list');

  const methods = await fetchJson('/api/payment-methods');
  assert.equal(methods.res.status, 200, '/api/payment-methods expected 200');
  assert.equal(methods.json?.ok, true, '/api/payment-methods missing ok: true');

  const challenge = await fetchJson('/api/payments/challenge');
  assert.equal(challenge.res.status, 200, '/api/payments/challenge expected 200');
  assert.ok(challenge.json?.challengeToken && challenge.json?.nonce, '/api/payments/challenge missing challengeToken/nonce');
  console.log(`  [PASS] Payment catalog & anti-spam challenge endpoints ready`);

  // 6. /api/metrics auth boundary & optional Prometheus/JSON verification
  const unauthMetrics = await fetchJson('/api/metrics');
  assert.ok(
    unauthMetrics.res.status === 401 || unauthMetrics.res.status === 403,
    `Unauthenticated /api/metrics must reject caller, got ${unauthMetrics.res.status}`
  );
  const metricsToken = String(process.env.METRICS_TOKEN || process.env.ADMIN_TOKEN || '').trim();
  if (metricsToken) {
    const jsonMetrics = await fetchJson('/api/metrics', {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(jsonMetrics.res.status, 200, `/api/metrics JSON expected 200, got ${jsonMetrics.res.status}`);
    assert.equal(jsonMetrics.json?.ok, true, '/api/metrics missing ok: true');
    assert.ok(Array.isArray(jsonMetrics.json?.metrics?.rateLimiters), '/api/metrics missing rateLimiters array');

    const promRes = await fetch(`${baseUrl}/api/metrics?format=prometheus`, {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(promRes.status, 200, `/api/metrics?format=prometheus expected 200, got ${promRes.status}`);
    const promText = await promRes.text();
    assert.ok(promText.includes('mrs_iptv_rate_limiter_active_buckets'), 'Prometheus output missing rate limiter bucket metric');
    assert.ok(promText.includes('mrs_iptv_security_threats_total'), 'Prometheus output missing threats counter');
    console.log(`  [PASS] /api/metrics (auth enforced; JSON & Prometheus scrape verified)`);
  } else {
    console.log(`  [PASS] /api/metrics auth boundary verified (HTTP ${unauthMetrics.res.status})`);
  }

  // 7. Home page HTML verification meta tags & Content-Security-Policy header (Monetag-only)
  const homeRes = await fetch(`${baseUrl}/`, { headers: { Accept: 'text/html' } });
  assert.equal(homeRes.status, 200, `GET / expected 200, got ${homeRes.status}`);
  const cspHeader = homeRes.headers.get('content-security-policy') || '';
  assert.ok(cspHeader.includes('script-src'), 'GET / missing Content-Security-Policy script-src');
  assert.ok(
    cspHeader.includes('https://uplcm.com') &&
      cspHeader.includes('https://*.uplcm.com') &&
      cspHeader.includes('https://*.monetag.com'),
    'CSP missing Monetag host allowlist'
  );
  assert.equal(
    /mitgo\.com|admitad\.com|rzekl\.com|adsterra|highperformanceformat\.com|pemsrv\.com|realsrv\.com/i.test(cspHeader),
    false,
    'CSP contains legacy non-Monetag ad hosts'
  );
  const homeHtml = await homeRes.text();
  const headMatch = homeHtml.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  assert.ok(headMatch, 'GET / missing <head>...</head> block');
  const headHtml = headMatch[1];
  assert.equal(/mitgo-verification|adsterra|admitad/i.test(headHtml), false, 'Home page <head> contains removed non-Monetag tags');
  assert.ok(
    headHtml.includes('<meta name="monetag" content="fa9656182dbc7301dcd9a2326441dcf3"'),
    'Home page <head> missing monetag verification meta tag'
  );
  console.log(`  [PASS] Home page <head> Monetag verification tag & Monetag-only CSP header verified`);

  // 8. Monetag ad-gate configuration (Live Run Mode testMode: false), daily gate status & static bundle consistency check
  const adsCfg = await fetchJson('/api/ads/config');
  assert.equal(adsCfg.res.status, 200, `/api/ads/config expected 200, got ${adsCfg.res.status}`);
  assert.equal(adsCfg.json?.ok, true, '/api/ads/config missing ok: true');
  assert.equal(adsCfg.json?.data?.testMode, false, '/api/ads/config testMode should be false in Live Run Mode');
  assert.equal(adsCfg.json?.data?.daily?.requiredAdsPerDay, 1, '/api/ads/config daily.requiredAdsPerDay should default to 1');
  assert.equal(adsCfg.json?.data?.monetag?.verificationId, 'fa9656182dbc7301dcd9a2326441dcf3', '/api/ads/config verificationId mismatch');
  assert.equal(adsCfg.json?.data?.monetag?.showRegularAds, true, '/api/ads/config monetag.showRegularAds should be true');
  assert.equal(adsCfg.json?.data?.formats?.banner, true, '/api/ads/config formats.banner should be true');
  assert.equal(adsCfg.json?.data?.formats?.sticky, true, '/api/ads/config formats.sticky should be true');
  assert.equal(adsCfg.json?.data?.formats?.interstitial, true, '/api/ads/config formats.interstitial should be true');
  assert.ok(Array.isArray(adsCfg.json?.data?.monetag?.zones) && adsCfg.json.data.monetag.zones.length === 10, '/api/ads/config expected 10 stored Monetag zones');
  for (const z of adsCfg.json.data.monetag.zones) {
    assert.ok(String(z?.url || '').startsWith('https://uplcm.com/4/'), `Unexpected Monetag zone URL: ${z?.url}`);
  }

  const adsStaticRes = await fetch(`${baseUrl}/ads.config.js`);
  assert.equal(adsStaticRes.status, 200, `GET /ads.config.js expected 200, got ${adsStaticRes.status}`);
  const adsStaticText = await adsStaticRes.text();
  assert.match(adsStaticText, /testMode:\s*false/, '/ads.config.js testMode should be false in Live Run Mode');
  assert.match(adsStaticText, /showRegularAds:\s*true/, '/ads.config.js showRegularAds should be true');
  assert.equal(/adsterra|admitad|mitgo/i.test(adsStaticText), false, '/ads.config.js contains legacy ad network references');

  const dailyStatus = await fetchJson('/api/daily/status?deviceId=smoke-test-device-01');
  assert.equal(dailyStatus.res.status, 200, `GET /api/daily/status expected 200, got ${dailyStatus.res.status}`);
  assert.equal(dailyStatus.json?.adsRequired, 1, '/api/daily/status adsRequired should default to 1');
  assert.equal(dailyStatus.json?.tier, 'none', '/api/daily/status unauthenticated tier should be none');

  const adGateStatus = await fetchJson('/api/status');
  assert.equal(adGateStatus.res.status, 401, `Unauthenticated /api/status expected 401, got ${adGateStatus.res.status}`);
  assert.equal(adGateStatus.json?.data?.active, false, 'Unauthenticated /api/status must return active: false');
  console.log(`  [PASS] Ad-gate Live Run Mode defaults, /api/daily/status, ads.config.js sync, and /api/status boundary verified (10 Monetag zones)`);

  // 9. Helmet security headers, strict API CORS policy & custom header validation
  assert.equal(homeRes.headers.get('x-powered-by'), null, 'X-Powered-By header must be suppressed');
  assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff', 'Expected X-Content-Type-Options: nosniff');
  assert.equal(String(homeRes.headers.get('x-frame-options') || '').toUpperCase(), 'SAMEORIGIN', 'Expected X-Frame-Options: SAMEORIGIN');
  assert.equal(homeRes.headers.get('x-permitted-cross-domain-policies'), 'none', 'Expected X-Permitted-Cross-Domain-Policies: none');
  assert.ok(homeRes.headers.get('referrer-policy'), 'Expected Referrer-Policy header');
  assert.ok(headHtml.includes('<link rel="sitemap"') && headHtml.includes('/sitemap.xml'), 'Home page <head> missing sitemap reference');
  assert.ok(headHtml.includes('<link rel="canonical"'), 'Home page <head> missing canonical URL link');
  assert.ok(headHtml.includes('property="og:title"') && headHtml.includes('property="og:url"'), 'Home page <head> missing OpenGraph SEO tags');
  assert.ok(headHtml.includes('name="twitter:card"') && headHtml.includes('application/ld+json'), 'Home page <head> missing Twitter/JSON-LD SEO tags');

  const evilOriginRes = await fetch(`${baseUrl}/api/plans`, {
    headers: { Origin: 'https://evil.example.com', Accept: 'application/json' },
  });
  assert.equal(evilOriginRes.status, 403, `Expected HTTP 403 for disallowed API CORS origin, got ${evilOriginRes.status}`);

  const badOriginRes = await fetch(`${baseUrl}/api/plans`, {
    headers: { Origin: 'not-a-valid-origin', Accept: 'application/json' },
  });
  assert.equal(badOriginRes.status, 403, `Expected HTTP 403 for malformed Origin header, got ${badOriginRes.status}`);

  const badHeaderRes = await fetch(`${baseUrl}/api/plans`, {
    headers: { 'x-device-id': '../../etc/passwd', Accept: 'application/json' },
  });
  assert.equal(badHeaderRes.status, 400, `Expected HTTP 400 for invalid x-device-id header, got ${badHeaderRes.status}`);

  const badIdemRes = await fetch(`${baseUrl}/api/plans`, {
    headers: { 'Idempotency-Key': '<script>alert(1)</script>', Accept: 'application/json' },
  });
  assert.equal(badIdemRes.status, 400, `Expected HTTP 400 for invalid Idempotency-Key header, got ${badIdemRes.status}`);

  const ssrfProbeRes = await fetch(
    `${baseUrl}/api/stream/pre-probe?url=${encodeURIComponent('http://127.0.0.1:3000/api/health')}`
  );
  assert.equal(ssrfProbeRes.status, 403, `Expected HTTP 403 for /api/stream/pre-probe SSRF target, got ${ssrfProbeRes.status}`);

  const ssrfDiagnoseRes = await fetch(`${baseUrl}/api/ai/diagnose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelName: 'Probe', m3u8Url: 'http://169.254.169.254/latest/meta-data/' }),
  });
  assert.equal(ssrfDiagnoseRes.status, 403, `Expected HTTP 403 for /api/ai/diagnose SSRF target, got ${ssrfDiagnoseRes.status}`);

  const ssrfDoctorRes = await fetch(`${baseUrl}/api/m3u-doctor/check?url=${encodeURIComponent('http://127.0.0.1:3000/api/health')}`);
  assert.equal(ssrfDoctorRes.status, 403, `Expected HTTP 403 for /api/m3u-doctor/check SSRF target, got ${ssrfDoctorRes.status}`);
  console.log(`  [PASS] Helmet headers, strict API CORS (403), custom header validation (400), and SSRF guards verified`);

  // 10. M3U Doctor configuration & enhanced admin auth boundaries
  const doctorStatus = await fetchJson('/api/m3u-doctor/status');
  assert.equal(doctorStatus.res.status, 200, `/api/m3u-doctor/status expected 200, got ${doctorStatus.res.status}`);
  assert.ok(doctorStatus.json?.config && typeof doctorStatus.json.config.probeTimeoutMs === 'number', '/api/m3u-doctor/status missing config summary');

  const unauthDoctorLogs = await fetchJson('/api/m3u-doctor/logs');
  assert.equal(unauthDoctorLogs.res.status, 401, `Unauthenticated /api/m3u-doctor/logs expected 401, got ${unauthDoctorLogs.res.status}`);

  const unauthDoctorConfig = await fetchJson('/api/m3u-doctor/config');
  assert.equal(unauthDoctorConfig.res.status, 401, `Unauthenticated /api/m3u-doctor/config expected 401, got ${unauthDoctorConfig.res.status}`);

  const unauthMaint = await fetchJson('/api/backend/maintenance');
  assert.equal(unauthMaint.res.status, 401, `Unauthenticated /api/backend/maintenance expected 401, got ${unauthMaint.res.status}`);
  console.log(`  [PASS] M3U Doctor config summary & enhanced admin auth boundaries verified`);

  // 11. SEO endpoints (robots.txt & sitemap.xml)
  const robotsRes = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(robotsRes.status, 200, `GET /robots.txt expected 200, got ${robotsRes.status}`);
  const robotsTxt = await robotsRes.text();
  assert.ok(robotsTxt.includes('User-agent: *') && robotsTxt.includes('Allow: /') && robotsTxt.includes('Sitemap:'), '/robots.txt missing expected directives');
  assert.equal(/\/admin|\/api\//i.test(robotsTxt), false, '/robots.txt must not expose private/admin routes');

  const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
  assert.equal(sitemapRes.status, 200, `GET /sitemap.xml expected 200, got ${sitemapRes.status}`);
  const sitemapXml = await sitemapRes.text();
  assert.ok(sitemapXml.includes('<urlset') && sitemapXml.includes('<loc>https://'), '/sitemap.xml missing valid urlset');
  console.log(`  [PASS] SEO /robots.txt and /sitemap.xml verified`);

  console.log('[Smoke Check] All deployment checks passed.');
}

run().catch((err) => {
  console.error('[Smoke Check] FAILED:', err?.message || err);
  process.exit(1);
});
