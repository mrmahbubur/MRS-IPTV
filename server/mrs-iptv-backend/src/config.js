// Central configuration. Everything tunable lives here or in .env (see .env.example).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
try { process.loadEnvFile(); } catch { /* no .env file – environment variables only */ }

const env = process.env;
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));
const boundedInt = (v, d, min, max) => {
  if (v === undefined || v === '') return d;
  const n = Number.parseInt(String(v).trim(), 10);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
};
const num = (v, d) => (v === undefined || v === '' ? d : Number.parseFloat(v));
const list = (v, d) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d);
const validId = (v, re, fallback, label) => {
  const s = String(v || '').trim();
  if (!s) return fallback;
  if (re.test(s)) return s;
  console.warn(`[Config] Ignoring invalid ${label}; falling back to default.`);
  return fallback;
};
const isApprovedMonetagHost = (rawHost) => {
  if (typeof rawHost !== 'string') return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  if (/[^a-z0-9.-]/.test(host)) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
    if (label.startsWith('xn--')) return false;
  }
  return host === 'uplcm.com' || host.endsWith('.uplcm.com') || host === 'monetag.com' || host.endsWith('.monetag.com');
};
const hasUnsafePathSegments = (rawPath) => {
  if (!rawPath) return false;
  if (rawPath.startsWith('//') || rawPath.includes('//') || rawPath.includes('\\')) return true;
  if (/[;@?#|$*+,()![\]^{}]/.test(rawPath)) return true;
  if (/%(?:2e|2f|5c|25|3b|40|7c|7b|7d|5b|5d|5e|22|27|3c|3e|60|28|29|21|0[0-9a-f]|1[0-9a-f]|7f|[89a-f][0-9a-f]|u[0-9a-f]{4})/i.test(rawPath)) return true;
  for (const seg of rawPath.split('/')) {
    if (seg === '.' || seg === '..') return true;
    if (!/^[A-Za-z0-9._~-]{0,128}$/.test(seg)) return true;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return true;
      if (!/^[A-Za-z0-9._~-]{0,128}$/.test(decoded)) return true;
      if (/[\u0000-\u001F\u007F-\u009F<>`'"\s;@?#|$*+,()![\]^{}]/.test(decoded)) return true;
    } catch {
      return true;
    }
  }
  return false;
};

export function parseSafeHttpHostHeader(rawHostHeader) {
  if (typeof rawHostHeader !== 'string') return null;
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.length > 259) return null;
  if (/[\s,@/\\?#%;<>`'"$^*+()!{}|=\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) {
    return null;
  }
  if (/[^\x21-\x7E]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const m = /^\[::1\](?::([1-9][0-9]{0,4}))?$/.exec(trimmed);
    if (!m) return null;
    let port = null;
    if (m[1]) {
      const parsedPort = Number.parseInt(m[1], 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
    }
    return { host: port !== null ? `[::1]:${port}` : '[::1]', hostname: '[::1]', port };
  }
  if (trimmed.includes(']')) return null;

  const firstColon = trimmed.indexOf(':');
  let hostname = trimmed;
  let port = null;
  if (firstColon !== -1) {
    if (trimmed.indexOf(':', firstColon + 1) !== -1) return null;
    hostname = trimmed.slice(0, firstColon);
    const portStr = trimmed.slice(firstColon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) return null;
    const parsedPort = Number.parseInt(portStr, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    port = parsedPort;
  }
  if (!hostname || hostname.length > 253) return null;
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return { host: port !== null ? `${hostname}:${port}` : hostname, hostname, port };
  }
  if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return null;
  if (/[^a-z0-9.-]/.test(hostname)) return null;
  const labels = hostname.split('.');
  if (labels.length < 2) return null;
  if (labels.every((l) => /^\d+$/.test(l))) {
    if (!/^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(hostname)) {
      return null;
    }
    return { host: port !== null ? `${hostname}:${port}` : hostname, hostname, port };
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
    if (label.startsWith('xn--')) return null;
  }
  return { host: port !== null ? `${hostname}:${port}` : hostname, hostname, port };
}

export function parseSafeForwardedHostHeader(rawForwardedHostHeader, maxHops = 5) {
  if (typeof rawForwardedHostHeader !== 'string') return null;
  const trimmed = rawForwardedHostHeader.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (trimmed.startsWith(',') || trimmed.endsWith(',')) return null;
  if (/[\r\n\0\t\v\f\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) {
    return null;
  }
  const hops = trimmed.split(',');
  if (hops.length === 0 || hops.length > maxHops) return null;
  let primary = null;
  for (const hop of hops) {
    const parsed = parseSafeHttpHostHeader(hop);
    if (!parsed) return null;
    if (!primary) primary = parsed;
  }
  return primary;
}

export function validateHostHeaders(rawHostHeader, rawForwardedHostHeader, rawHeaders) {
  if (Array.isArray(rawHeaders)) {
    let rawHostCount = 0;
    let rawForwardedHostCount = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = typeof rawHeaders[i] === 'string' ? rawHeaders[i].toLowerCase() : '';
      if (name === 'host') rawHostCount += 1;
      else if (name === 'x-forwarded-host') rawForwardedHostCount += 1;
    }
    if (rawHostCount > 1) {
      return { ok: false, header: 'host', message: 'Invalid duplicate Host header' };
    }
    if (rawForwardedHostCount > 1) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid duplicate X-Forwarded-Host header' };
    }
  }
  let host = null;
  if (rawHostHeader !== undefined) {
    if (Array.isArray(rawHostHeader)) {
      return { ok: false, header: 'host', message: 'Invalid duplicate Host header' };
    }
    const parsedHost = parseSafeHttpHostHeader(rawHostHeader);
    if (!parsedHost) {
      return { ok: false, header: 'host', message: 'Invalid Host header format' };
    }
    host = parsedHost;
  }
  let forwardedHost = null;
  if (rawForwardedHostHeader !== undefined) {
    if (Array.isArray(rawForwardedHostHeader)) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid duplicate X-Forwarded-Host header' };
    }
    const parsedForwarded = parseSafeForwardedHostHeader(rawForwardedHostHeader);
    if (!parsedForwarded) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid X-Forwarded-Host header format' };
    }
    forwardedHost = parsedForwarded;
  }
  return { ok: true, host, forwardedHost };
}

const validMonetagUrl = (v, label) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (
    s.length > 512 ||
    /[\s\\<>`'"@#;|$*+,()![\]^{}\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(s) ||
    /[^\x21-\x7E]/.test(s) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|7f|20|21|22|23|24|25|26|27|28|29|2a|2b|2c|2e|2f|3a|3b|3c|3d|3e|3f|40|5b|5c|5d|5e|60|7b|7c|7d|7e|[89a-f][0-9a-f]|u[0-9a-f]{4})/i.test(s) ||
    !/^https:\/\//i.test(s)
  ) {
    console.warn(`[Config] Ignoring invalid ${label}; falling back to empty.`);
    return '';
  }
  const afterScheme = s.slice(8);
  const boundaryIdx = afterScheme.search(/[/?#]/);
  const rawAuthority = boundaryIdx === -1 ? afterScheme : afterScheme.slice(0, boundaryIdx);
  const rawPathOnly = (boundaryIdx === -1 ? '' : afterScheme.slice(boundaryIdx)).split(/[?#]/)[0];
  if (
    !rawAuthority ||
    /[@:\\/%;]/.test(rawAuthority) ||
    !isApprovedMonetagHost(rawAuthority) ||
    !rawPathOnly ||
    rawPathOnly === '/' ||
    hasUnsafePathSegments(rawPathOnly)
  ) {
    console.warn(`[Config] Ignoring invalid ${label}; falling back to empty.`);
    return '';
  }
  try {
    const parsed = new URL(s);
    if (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      !parsed.hash &&
      isApprovedMonetagHost(parsed.hostname) &&
      parsed.pathname &&
      parsed.pathname !== '/' &&
      !hasUnsafePathSegments(parsed.pathname) &&
      (!parsed.search || /^\?[A-Za-z0-9._~=&-]{1,128}$/.test(parsed.search))
    ) {
      return parsed.href;
    }
  } catch {}
  console.warn(`[Config] Ignoring invalid ${label}; falling back to empty.`);
  return '';
};

// ---------------------------------------------------------------------------
// Plans. Prices are the ones shown in the VIP Pass modal.
// BDT is used for bKash / Nagad. USD is used for Binance Pay, Skrill, Payoneer.
// ---------------------------------------------------------------------------
export const PLANS = {
  '1m':  { id: '1m',  months: 1,  durationDays: 30,  label: '1 Month',   prices: { BDT: 110,  USD: 1 } },
  '2m':  { id: '2m',  months: 2,  durationDays: 60,  label: '2 Months',  prices: { BDT: 210,  USD: 2 } },
  '6m':  { id: '6m',  months: 6,  durationDays: 180, label: '6 Months',  prices: { BDT: 610,  USD: 6 } },
  '12m': { id: '12m', months: 12, durationDays: 365, label: '12 Months', prices: { BDT: 1220, USD: 12 } },
};
export const PLAN_IDS = Object.keys(PLANS);

// ---------------------------------------------------------------------------
// Payment channels.
//  senderMatch: the payer's number in the receiving SMS must equal the
//               WhatsApp/mobile number typed in the checkout form.
// ---------------------------------------------------------------------------
export const CHANNELS = {
  bkash:    { id: 'bkash',    label: 'bKash Personal',  currency: 'BDT', regions: ['BD'],         senderMatch: true  },
  nagad:    { id: 'nagad',    label: 'Nagad Personal',  currency: 'BDT', regions: ['BD'],         senderMatch: true  },
  binance:  { id: 'binance',  label: 'Binance Pay',     currency: 'USD', regions: ['BD', 'INTL'], senderMatch: false },
  skrill:   { id: 'skrill',   label: 'Skrill',          currency: 'USD', regions: ['INTL'],       senderMatch: false },
  payoneer: { id: 'payoneer', label: 'Payoneer',        currency: 'USD', regions: ['INTL'],       senderMatch: false },
};

const production = env.NODE_ENV === 'production';
const isRender = Boolean(env.RENDER || env.RENDER_EXTERNAL_URL || env.RENDER_SERVICE_ID || env.RENDER_INSTANCE_ID);
const isVercel = Boolean(env.VERCEL);
const dataDir = String(env.DATA_DIR || '').trim();
const dbPath = env.DB_PATH || (dataDir ? path.join(dataDir, 'mrs.sqlite') : 'data/mrs.sqlite');
const renderExternalUrl = String(env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const normalizeHttpsHost = (raw) => {
  const clean = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return clean ? `https://${clean}` : '';
};
const vercelUrl = normalizeHttpsHost(env.VERCEL_URL);
const vercelProdUrl = normalizeHttpsHost(env.VERCEL_PROJECT_PRODUCTION_URL);
const vercelBranchUrl = normalizeHttpsHost(env.VERCEL_BRANCH_URL);
const appUrl = String(env.APP_URL || '').trim().replace(/\/+$/, '');
const siteUrlEnv = String(env.SITE_URL || '').trim().replace(/\/+$/, '');
const ephemeralSecrets = new Map();
let persistedSecretsCache = null;

const runtimeSecret = (name) => {
  if (ephemeralSecrets.has(name)) return ephemeralSecrets.get(name);
  const useMemoryOnly = env.NODE_ENV === 'test' || dbPath === ':memory:';
  const secretsFile = path.join(path.dirname(path.resolve(dbPath)), '.runtime-secrets.json');

  if (!useMemoryOnly) {
    if (!persistedSecretsCache) {
      try {
        persistedSecretsCache = fs.existsSync(secretsFile)
          ? JSON.parse(fs.readFileSync(secretsFile, 'utf8'))
          : {};
      } catch {
        persistedSecretsCache = {};
      }
    }
    if (typeof persistedSecretsCache[name] === 'string' && persistedSecretsCache[name].length >= 32) {
      ephemeralSecrets.set(name, persistedSecretsCache[name]);
      return persistedSecretsCache[name];
    }
  }

  const generated = randomBytes(32).toString('hex');
  ephemeralSecrets.set(name, generated);

  if (!useMemoryOnly) {
    try {
      persistedSecretsCache[name] = generated;
      fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
      fs.writeFileSync(secretsFile, JSON.stringify(persistedSecretsCache, null, 2), { mode: 0o600 });
    } catch {
      // Fall back to in-memory secret if filesystem is read-only
    }
  }

  return generated;
};

export const config = {
  production,
  isRender,
  port: int(env.PORT, 8787),
  host: env.HOST || '0.0.0.0',
  dbPath,
  uploadDir: env.UPLOAD_DIR || (dataDir ? path.join(dataDir, 'uploads') : 'data/uploads'),
  siteOrigins: Array.from(new Set([
    ...list(env.SITE_ORIGINS, ['https://shahin-iptv.ai.studio']),
    ...(renderExternalUrl ? [renderExternalUrl] : []),
    ...(vercelUrl ? [vercelUrl] : []),
    ...(vercelProdUrl ? [vercelProdUrl] : []),
    ...(vercelBranchUrl ? [vercelBranchUrl] : []),
    ...(appUrl ? [appUrl] : []),
    ...(siteUrlEnv ? [siteUrlEnv] : []),
  ])),
  trustProxy: int(env.TRUST_PROXY, (isRender || isVercel || production) ? 1 : 0),

  adminToken: env.ADMIN_TOKEN || runtimeSecret('admin'),
  ingestKey: env.INGEST_KEY || runtimeSecret('ingest'),
  smsWebhookSecret: env.SMS_WEBHOOK_SECRET || env.INGEST_KEY || runtimeSecret('ingest'),
  tokenSecret: env.TOKEN_SECRET || runtimeSecret('token'),
  securitySecret: env.SECURITY_SECRET || runtimeSecret('security'),
  internalWebhookSecret: env.INTERNAL_WEBHOOK_SECRET || runtimeSecret('internal-webhook'),
  orderTtlMinutes: int(env.ORDER_TTL_MINUTES, 60),

  // Activation codes
  codeLength: int(env.CODE_LENGTH, 10),
  codeFormat: env.CODE_FORMAT || 'mrs', // mrs (MRS-1M-XXXX-XXXX-XXXX) | numeric (10-digit)
  autoRefill: bool(env.AUTO_REFILL_CODES, false),
  refillBatch: int(env.REFILL_BATCH, 200),
  lowStockThreshold: int(env.LOW_STOCK_THRESHOLD, 50),
  defaultDeviceLimit: int(env.DEFAULT_DEVICE_LIMIT, 2),
  expiryFrom: env.EXPIRY_FROM === 'issue' ? 'issue' : 'activation', // when the plan clock starts

  // Verification policy
  pendingTtlHours: int(env.PENDING_TTL_HOURS, 48),          // how long we wait for a payment to show up
  paymentMaxAgeHours: int(env.PAYMENT_MAX_AGE_HOURS, 72),   // a payment older than this (vs. the order) goes to manual review
  amountTolerancePct: num(env.AMOUNT_TOLERANCE_PCT, 0),
  emailMxCheck: bool(env.EMAIL_MX_CHECK, true),
  maxOrdersPerEmailPerDay: int(env.MAX_ORDERS_PER_EMAIL_PER_DAY, 6),
  maxScreenshotBytes: int(env.MAX_SCREENSHOT_BYTES, 3 * 1024 * 1024),

  checkoutShield: {
    requireChallenge: bool(env.CHECKOUT_CHALLENGE_REQUIRED, env.NODE_ENV !== 'test'),
    difficulty: Math.max(8, Math.min(16, int(env.CHECKOUT_POW_DIFFICULTY, 10))),
    turnstileSiteKey: String(env.TURNSTILE_SITE_KEY || '').trim(),
    turnstileSecretKey: String(env.TURNSTILE_SECRET_KEY || '').trim(),
    hcaptchaSiteKey: String(env.HCAPTCHA_SITE_KEY || '').trim(),
    hcaptchaSecretKey: String(env.HCAPTCHA_SECRET_KEY || '').trim(),
  },

  // Receiving accounts served dynamically to front end via GET /api/payment-methods
  receivingAccounts: {
    bkash: {
      account: env.RECEIVING_BKASH || '01810853282',
      accountType: env.RECEIVING_BKASH_TYPE || 'Personal (Send Money)',
    },
    nagad: {
      account: env.RECEIVING_NAGAD || '+8801792322734',
      accountType: env.RECEIVING_NAGAD_TYPE || 'Personal (Send Money)',
    },
    binance: {
      uid: env.RECEIVING_BINANCE_UID || '38927942',
      payId: env.RECEIVING_BINANCE_ID || 'mrxshahin',
      accountType: 'Binance Pay UID / Pay ID',
    },
    skrill: {
      account: env.RECEIVING_SKRILL || '407108385',
      email: env.RECEIVING_SKRILL_EMAIL || '',
      accountType: 'Skrill Customer ID',
    },
    payoneer: {
      account: env.RECEIVING_PAYONEER || '108003450',
      accountType: 'Payoneer Customer ID',
    },
  },

  ingest: {
    smsSenders: {
      bkash: list(env.BKASH_SMS_SENDERS, ['bKash']),
      nagad: list(env.NAGAD_SMS_SENDERS, ['NAGAD', 'Nagad']),
    },
    emailDomains: {
      skrill: list(env.SKRILL_EMAIL_DOMAINS, ['skrill.com']),
      payoneer: list(env.PAYONEER_EMAIL_DOMAINS, ['payoneer.com']),
    },
    requireDkim: bool(env.INGEST_REQUIRE_DKIM, true),
  },

  providers: {
    bkash: {
      enabled: bool(env.BKASH_MERCHANT_ENABLED, false),
      webhookSecret: env.BKASH_WEBHOOK_SECRET || '',
    },
    nagad: {
      enabled: bool(env.NAGAD_MERCHANT_ENABLED, false),
      webhookSecret: env.NAGAD_WEBHOOK_SECRET || '',
    },
    binance: {
      enabled: bool(env.BINANCE_WEBHOOK_ENABLED, false),
      webhookSecret: env.BINANCE_WEBHOOK_SECRET || '',
      webhookPublicKey: env.BINANCE_WEBHOOK_PUBLIC_KEY || '',
    },
    skrill: {
      enabled: bool(env.SKRILL_WEBHOOK_ENABLED, false),
      merchantId: env.SKRILL_MERCHANT_ID || '',
      secretWord: env.SKRILL_SECRET_WORD || '',
      payToEmail: env.SKRILL_PAY_TO_EMAIL || '',
    },
    payoneer: {
      enabled: bool(env.PAYONEER_WEBHOOK_ENABLED, false),
      webhookSecret: env.PAYONEER_WEBHOOK_SECRET || '',
    },
  },

  binance: {
    key: env.BINANCE_API_KEY || '',
    secret: env.BINANCE_API_SECRET || '',
    baseUrl: env.BINANCE_API_BASE || 'https://api.binance.com',
    pollSeconds: int(env.BINANCE_POLL_SECONDS, 60),
    lookbackHours: int(env.BINANCE_LOOKBACK_HOURS, 72),
    orderTypes: list(env.BINANCE_ORDER_TYPES, ['C2C', 'PAY']),
    stableAssets: list(env.BINANCE_ACCEPTED_ASSETS, ['USDT', 'USDC', 'FDUSD', 'BUSD', 'USD']),
    // A Binance nickname is not unique/secret, so nickname-only claims are
    // sent to manual review unless you explicitly turn this on.
    nicknameAuto: bool(env.BINANCE_NICKNAME_AUTO, false),
  },

  mail: (() => {
    const cleanPass = (() => {
      let p = String(env.SMTP_PASS || '').trim();
      if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
        p = p.slice(1, -1).trim();
      }
      const noSpace = p.replace(/\s+/g, '');
      if (noSpace.length === 16 && !noSpace.includes('@')) p = noSpace;
      if (!p || p === 'your-app-password-here' || p.length < 6) return '';
      return p;
    })();
    const smtpUser = String(env.SMTP_USER || '').trim();
    const rawAdmin = String(env.ADMIN_EMAIL || 'mr216873@gmail.com').trim();
    const adminMatch = rawAdmin.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const adminEmail = adminMatch ? adminMatch[0].toLowerCase() : 'mr216873@gmail.com';
    const inferredHost = env.SMTP_HOST || (smtpUser.toLowerCase().includes('@gmail.com') ? 'smtp.gmail.com' : '');
    const inferredPort = int(env.SMTP_PORT, inferredHost.includes('gmail') ? 587 : 587);
    const hasSmtpCreds = Boolean(inferredHost && smtpUser && cleanPass);
    return {
      transport: env.MAIL_TRANSPORT || (hasSmtpCreds ? 'smtp' : 'console'), // smtp | console | json
      host: inferredHost,
      port: inferredPort,
      user: smtpUser,
      pass: cleanPass,
      adminEmail,
      sendSubmissionCopy: bool(env.SEND_SUBMISSION_COPY, true),
      from: env.MAIL_FROM || (smtpUser ? `M R S IPTV <${smtpUser}>` : 'M R S IPTV <no-reply@mrs-iptv.local>'),
      replyTo: env.MAIL_REPLY_TO || smtpUser || '',
      maxAttempts: int(env.MAIL_MAX_ATTEMPTS, 8),
    };
  })(),

  brand: {
    name: 'M R S IPTV',
    tagline: 'TV NETWORK',
    siteUrl: siteUrlEnv || appUrl || renderExternalUrl || 'https://shahin-iptv.ai.studio',
    supportWhatsApp: env.SUPPORT_WHATSAPP || '+8801810853282',
    supportTelegram: env.SUPPORT_TELEGRAM || 'https://t.me/mrsiptv',
    supportFacebook: env.SUPPORT_FACEBOOK || 'https://facebook.com/mrsiptv',
  },

  // Live-channel verification engine (mrs-iptv-backend livecheck)
  checker: {
    sourcesFile: env.SOURCES_FILE || 'data/sources.json',
    concurrency: int(env.CHECK_CONCURRENCY, 4),
    timeoutMs: int(env.CHECK_TIMEOUT_MS, 5000),
    liveRecheckMs: int(env.LIVE_RECHECK_MIN, 10) * 60000,
    deadRecheckMs: int(env.DEAD_RECHECK_MIN, 360) * 60000,
    failThreshold: int(env.FAIL_THRESHOLD, 2),
    freshnessCheck: bool(env.FRESHNESS_CHECK, true),
    freshnessMaxWaitMs: int(env.FRESHNESS_MAX_WAIT_MS, 12000),
    acceptVod: bool(env.ACCEPT_VOD, false),
    allowPrivateNetworks: bool(env.ALLOW_PRIVATE_NETWORKS, false),
    tickMs: int(env.CHECK_TICK_SEC, 30) * 1000,
    batchSize: int(env.CHECK_BATCH, 40),
    perHostLimit: int(env.CHECK_PER_HOST, 1),
    batchSleepMs: int(env.CHECK_BATCH_SLEEP_MS, 2000),
    userAgent: env.CHECK_USER_AGENT || 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
  },

  // 1-Hour Rewarded VIP & Ad Gate configuration
  rewards: {
    durationMinutes: boundedInt(env.REWARD_DURATION_MINUTES, 60, 1, 1440),
    minWatchMs: boundedInt(env.REWARD_MIN_WATCH_MS, 15000, 1000, 300000),
    cooldownMinutes: boundedInt(env.REWARD_COOLDOWN_MINUTES, 180, 0, 1440),
    maxPerDevicePerDay: boundedInt(env.REWARD_MAX_PER_DEVICE_PER_DAY, 3, 0, 100),
    maxPerIpPerDay: boundedInt(env.REWARD_MAX_PER_IP_PER_DAY, 6, 0, 500),
    maxStartsPerIpPerHour: boundedInt(env.REWARD_MAX_STARTS_PER_IP_PER_HOUR, 20, 1, 1000),
    requirePostback: bool(env.REWARD_REQUIRE_POSTBACK, false),
    unlocksVipChannels: bool(env.REWARD_UNLOCKS_VIP_CHANNELS, true),
    countsTowardDailyPass: bool(env.REWARD_COUNTS_TOWARD_DAILY_PASS, true),
    monetagPostbackSecret: env.MONETAG_POSTBACK_SECRET || '',
    adsTestMode: false,
    monetagVerificationId: validId(env.MONETAG_VERIFICATION_ID, /^[A-Za-z0-9_-]{8,64}$/, 'fa9656182dbc7301dcd9a2326441dcf3', 'MONETAG_VERIFICATION_ID'),
    monetagVignetteZoneId: validId(env.MONETAG_VIGNETTE_ZONE_ID, /^[A-Za-z0-9_-]{1,32}$/, '11242067', 'MONETAG_VIGNETTE_ZONE_ID'),
    monetagInterstitialZoneId: validId(env.MONETAG_INTERSTITIAL_ZONE_ID || env.MONETAG_VIGNETTE_ZONE_ID, /^[A-Za-z0-9_-]{1,32}$/, '11242067', 'MONETAG_INTERSTITIAL_ZONE_ID'),
    monetagPopunderZoneId: validId(env.MONETAG_POPUNDER_ZONE_ID, /^[A-Za-z0-9_-]{1,32}$/, '11226634', 'MONETAG_POPUNDER_ZONE_ID'),
    monetagShowRegularAds: bool(env.MONETAG_SHOW_REGULAR_ADS, true),
    monetagBannerEnabled: bool(env.MONETAG_BANNER_ENABLED, true),
    monetagStickyEnabled: bool(env.MONETAG_STICKY_ENABLED, true),
    monetagPopunderEnabled: bool(env.MONETAG_POPUNDER_ENABLED, false),
    monetagInterstitialEnabled: bool(env.MONETAG_INTERSTITIAL_ENABLED, true),
    monetagPushEnabled: bool(env.MONETAG_PUSH_ENABLED, false),
    monetagPopunderCooldownMinutes: boundedInt(env.MONETAG_POPUNDER_COOLDOWN_MINUTES, 30, 1, 1440),
    monetagPopunderMaxPerDay: boundedInt(env.MONETAG_POPUNDER_MAX_PER_DAY, 3, 0, 20),
    monetagInterstitialCooldownSeconds: boundedInt(env.MONETAG_INTERSTITIAL_COOLDOWN_SECONDS, 180, 15, 3600),
    monetagInterstitialMaxPerDay: boundedInt(env.MONETAG_INTERSTITIAL_MAX_PER_DAY, 12, 0, 50),
    monetagPushDelaySeconds: boundedInt(env.MONETAG_PUSH_DELAY_SECONDS, 60, 5, 600),
    monetagPushMinVisits: boundedInt(env.MONETAG_PUSH_MIN_VISITS, 2, 1, 20),
    monetagPushDeclineDays: boundedInt(env.MONETAG_PUSH_DECLINE_DAYS, 30, 1, 365),
    monetagEmptySlotCollapseMs: boundedInt(env.MONETAG_EMPTY_SLOT_COLLAPSE_MS, 4000, 500, 15000),
    monetagRewardedEnabled: bool(env.MONETAG_REWARDED_ENABLED, false),
    monetagRewardedSnippet: String(env.MONETAG_REWARDED_SNIPPET || '').trim(),
    monetagRewardedShowFn: validId(env.MONETAG_REWARDED_SHOW_FN, /^[A-Za-z_$][A-Za-z0-9_$]{0,31}(\.[A-Za-z_$][A-Za-z0-9_$]{0,31}){0,3}$/, '', 'MONETAG_REWARDED_SHOW_FN'),
    monetagRewardedZoneId: validId(env.MONETAG_REWARDED_ZONE_ID, /^[A-Za-z0-9_-]{1,32}$/, '', 'MONETAG_REWARDED_ZONE_ID'),
    monetagRewardedUrl: validMonetagUrl(env.MONETAG_REWARDED_URL, 'MONETAG_REWARDED_URL'),
  },

  // Daily free TV ad requirement (Asia/Dhaka 04:00 -> 04:00 day window)
  daily: {
    requiredAdsPerDay: boundedInt(env.REQUIRED_ADS_PER_DAY, 1, 1, 2),
    dayTimezone: 'Asia/Dhaka',
    dayStartHour: boundedInt(env.DAILY_DAY_START_HOUR, 4, 0, 23),
    minWatchMs: boundedInt(env.DAILY_MIN_WATCH_MS, 10000, 1000, 120000),
    preloadTimeoutMs: boundedInt(env.DAILY_PRELOAD_TIMEOUT_MS, 4000, 1000, 15000),
    secondAdMinViewMinutes: boundedInt(env.DAILY_SECOND_AD_MIN_VIEW_MINUTES, 30, 1, 720),
    adFailureMode: env.AD_FAILURE_MODE === 'requireVip' ? 'requireVip' : 'allowOnce',
    failAllowOnceDays: boundedInt(env.AD_FAIL_ALLOW_ONCE_DAYS, 7, 1, 90),
    maxStartsPerDevicePerDay: boundedInt(env.DAILY_MAX_STARTS_PER_DEVICE_PER_DAY, 4, 1, 50),
    maxStartsPerIpPerDay: boundedInt(env.DAILY_MAX_STARTS_PER_IP_PER_DAY, 30, 1, 500),
    peakMatchAutoOneAd: bool(env.PEAK_MATCH_AUTO_ONE_AD, false),
    autoDropOffProtect: bool(env.AUTO_DROP_OFF_PROTECT, true),
  },
};

if (production) {
  if (config.mail.transport === 'console') {
    console.warn('[Notice] SMTP_* not configured; activation emails will be logged to console/database outbox.');
  }
}
