// Redeeming an activation code + entitlement tokens for the app.
//
// • Only codes that were ISSUED to a verified order can be redeemed. Unsold
//   inventory ('available') is rejected, so leaking the code pool is harmless.
// • A code binds to the first device that redeems it (1 device per code).
//   The same device may re-redeem to restore access (reinstall, cleared cache).
// • The plan clock starts at first activation (EXPIRY_FROM=issue to change).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config, PLANS } from './config.js';
import { get, all, run, tx, nowIso, audit } from './db.js';
import { addMonths, isValidCodeFormat } from './codes.js';
import { normalizeEmail } from './validators.js';
import {
  parseTimestampMs,
  isTimestampExpired,
  getRemainingTimestampSeconds,
  evaluateSessionExpiration,
  validateSessionStatus,
  evaluatePassExpiration,
  isDailyPassExpired,
} from '../../../src/lib/timestampHelper.js';

export {
  parseTimestampMs,
  isTimestampExpired,
  getRemainingTimestampSeconds,
  evaluateSessionExpiration,
  validateSessionStatus,
  evaluatePassExpiration,
  isDailyPassExpired,
};

const b64u = (b) => Buffer.from(b).toString('base64url');
export const DEVICE_ID_REGEX = /^[A-Za-z0-9_-]{12,128}$/;

export function sanitizeDeviceId(raw) {
  if (raw === null || raw === undefined || typeof raw === 'object') return null;
  const clean = String(raw).trim();
  return DEVICE_ID_REGEX.test(clean) ? clean : null;
}

export const hashDevice = (d) => createHash('sha256').update(String(d || '')).digest('hex').slice(0, 24);

// Brute-force protection on failed activation code guesses
const failedAttempts = new Map();
export function checkActivationLockout(key) {
  if (!key) return { blocked: false };
  const entry = failedAttempts.get(key);
  if (!entry) return { blocked: false };
  if (entry.lockUntil && !isTimestampExpired(entry.lockUntil)) {
    return { blocked: true, retryAfterSeconds: Math.max(1, getRemainingTimestampSeconds(entry.lockUntil)) };
  }
  if (isTimestampExpired(entry.firstAt + 15 * 60_000)) {
    failedAttempts.delete(key);
    return { blocked: false };
  }
  return { blocked: false };
}

export function recordActivationAttempt(key, ok) {
  if (!key) return;
  if (ok) {
    failedAttempts.delete(key);
    return;
  }
  const now = Date.now();
  const prev = failedAttempts.get(key);
  const windowExpired = !prev || isTimestampExpired(prev.firstAt + 15 * 60_000, now);
  const count = windowExpired ? 1 : prev.count + 1;
  const firstAt = windowExpired ? now : prev.firstAt;
  const lockUntil = count >= 8 ? now + 15 * 60_000 : null;
  failedAttempts.set(key, { count, firstAt, lockUntil });
}

export function normalizeCodeInput(raw) {
  const cleaned = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('MRS')) {
    const rest = cleaned.slice(3);
    const m = rest.match(/^(1M|2M|6M|12M)([A-Z0-9]{4})([A-Z0-9]{4})([A-Z0-9]{4})$/);
    if (m) return `MRS-${m[1]}-${m[2]}-${m[3]}-${m[4]}`;
  }
  return String(raw ?? '').trim().toUpperCase();
}

const TOKEN_PART_REGEX = /^[A-Za-z0-9_-]+$/;

export function signToken(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('Token payload must be a plain object');
  }
  const normalized = {
    ...payload,
    iat: typeof payload.iat === 'number' && Number.isFinite(payload.iat)
      ? Math.floor(payload.iat)
      : Math.floor(Date.now() / 1000),
    jti: typeof payload.jti === 'string' && /^[A-Za-z0-9_-]{12,64}$/.test(payload.jti)
      ? payload.jti
      : randomBytes(12).toString('hex'),
  };
  const body = b64u(JSON.stringify(normalized));
  return `${body}.${createHmac('sha256', config.tokenSecret).update(body).digest('base64url')}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig || !TOKEN_PART_REGEX.test(body) || !TOKEN_PART_REGEX.test(sig)) return null;
  const expect = createHmac('sha256', config.tokenSecret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.exp !== undefined && (!Number.isFinite(Number(parsed.exp)) || Number(parsed.exp) <= 0)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const entitlement = (row, deviceId, extra = {}) => {
  const plan = PLANS[row.plan] || PLANS['1m'];
  const expiresIso = row.expires_at || row.ends_at;
  const expiresMs = parseTimestampMs(expiresIso);
  const exp = Number.isFinite(expiresMs) ? Math.floor(expiresMs / 1000) : 0;
  const remainingSec = getRemainingTimestampSeconds(expiresIso);
  const daysRemaining = remainingSec > 0 ? Math.ceil(remainingSec / 86400) : 0;
  return {
    active: true,
    kind: 'vip',
    tier: 'vip',
    plan: plan.id,
    planLabel: plan.label,
    months: plan.months,
    durationDays: plan.durationDays || plan.months * 30,
    activatedAt: row.activated_at || row.starts_at,
    expiresAt: expiresIso,
    daysRemaining,
    deviceLimit: extra.deviceLimit ?? 1,
    devices: extra.devices,
    email: extra.email,
    token: signToken({
      v: extra.v || 1,
      kind: 'vip',
      cid: row.id,
      eid: extra.entitlementId || null,
      dev: hashDevice(deviceId),
      plan: plan.id,
      email: extra.email || null,
      exp,
    }),
  };
};

/**
 * Computes the Asia/Dhaka (UTC+6) daily ad-gate window starting at dayStartHour (default 04:00).
 * A day runs [dayStartHour:00 Dhaka, next day dayStartHour:00 Dhaka).
 */
export function getDhakaDayWindow(dayStartHour = config.daily?.dayStartHour ?? 4, nowMs = Date.now()) {
  const cleanHour = Math.min(23, Math.max(0, Number.isFinite(Number(dayStartHour)) ? Math.trunc(Number(dayStartHour)) : 4));
  const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
  const dhakaNow = new Date(nowMs + DHAKA_OFFSET_MS);
  const dhakaHour = dhakaNow.getUTCHours();

  // If before dayStartHour in Dhaka, still belongs to previous Dhaka calendar day
  const shifted = new Date(nowMs + DHAKA_OFFSET_MS - (dhakaHour < cleanHour ? 24 * 60 * 60 * 1000 : 0));
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const date = shifted.getUTCDate();

  const day = `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
  const dayStartMs = Date.UTC(year, month, date, cleanHour, 0, 0, 0) - DHAKA_OFFSET_MS;
  const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000;

  return {
    day,
    dayStartHour: cleanHour,
    dayStartMs,
    dayEndMs,
    dayStartIso: new Date(dayStartMs).toISOString(),
    dayEndIso: new Date(dayEndMs).toISOString(),
  };
}

/**
 * @param {{ deviceId?: string, deviceHash?: string, day: string, adsDone: number, adsRequired: number, expiresAtMs: number }} opts
 */
export function issueDailyPassToken({ deviceId, deviceHash: explicitHash, day, adsDone, adsRequired, expiresAtMs }) {
  const devHash = explicitHash || hashDevice(deviceId);
  const expMs = Number(expiresAtMs);
  const expUnix = Math.floor(expMs / 1000);
  const dayEndAt = Number.isFinite(expMs) && expMs > 0 ? new Date(expMs).toISOString() : null;
  return signToken({
    v: 1,
    kind: 'daily',
    dev: devHash,
    day: String(day),
    dayEndAt,
    adsDone: Number(adsDone || 1),
    req: Number(adsRequired || 1),
    exp: expUnix,
  });
}

const fail = (status, code, message, friendlyCode = null, meta = null) => ({
  ok: false,
  status,
  code,
  friendlyCode: friendlyCode || code.toUpperCase(),
  message,
  ...(meta && typeof meta === 'object' ? meta : {}),
});

export function formatApiError(r) {
  return {
    code: r.code,
    friendlyCode: r.friendlyCode || String(r.code || 'ERROR').toUpperCase(),
    message: r.message,
    ...(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    ...(r.deviceLimit !== undefined ? { deviceLimit: r.deviceLimit } : {}),
    ...(r.devicesCount !== undefined ? { devicesCount: r.devicesCount } : {}),
    ...(r.expiredAt !== undefined ? { expiredAt: r.expiredAt } : {}),
    ...(r.plan !== undefined ? { plan: r.plan } : {}),
    ...(r.planLabel !== undefined ? { planLabel: r.planLabel } : {}),
  };
}

export function redeem({ code, deviceId }) {
  const c = normalizeCodeInput(code);
  const digitsOnly = String(code ?? '').replace(/[\s-]/g, '');
  const resolvedCode = /^\d+$/.test(digitsOnly) ? digitsOnly : c;

  if (!isValidCodeFormat(resolvedCode)) {
    return fail(400, 'invalid_format', 'Enter the activation code from your email (e.g. MRS-1M-XXXX-XXXX-XXXX or 10-digit pass code).', 'INVALID_CODE');
  }
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  if (!cleanDeviceId) {
    return fail(400, 'invalid_device', 'Missing device identifier', 'INVALID_DEVICE');
  }
  deviceId = cleanDeviceId;

  return tx(() => {
    const row = get('SELECT * FROM codes WHERE code=?', resolvedCode);
    if (!row || row.status === 'available') {
      return fail(404, 'invalid_code', 'This activation code is not valid.', 'INVALID_CODE');
    }
    const rowPlan = PLANS[row.plan] || PLANS['1m'];
    if (row.status === 'revoked') {
      return fail(403, 'revoked', 'This code has been disabled. Contact support.', 'REVOKED', {
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }

    if (row.status === 'issued') {
      const now = new Date();
      const from = config.expiryFrom === 'issue' && row.issued_at ? new Date(row.issued_at) : now;
      const expires = addMonths(from, PLANS[row.plan].months).toISOString();
      run("UPDATE codes SET status='redeemed', device_id=?, activated_at=?, expires_at=? WHERE id=?", deviceId, now.toISOString(), expires, row.id);
      audit('user', 'code_activated', row.order_id || null, { plan: row.plan });
      return { ok: true, ...entitlement({ ...row, activated_at: now.toISOString(), expires_at: expires }, deviceId) };
    }

    // already redeemed
    if (isTimestampExpired(row.expires_at)) {
      return fail(410, 'expired', 'This pass has expired. Get a new VIP Pass to continue.', 'EXPIRED', {
        expiredAt: row.expires_at,
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    if (!row.device_id) {
      run('UPDATE codes SET device_id=? WHERE id=?', deviceId, row.id);
      audit('user', 'code_rebound', row.order_id, { plan: row.plan });
      return { ok: true, ...entitlement({ ...row, device_id: deviceId }, deviceId) };
    }
    if (row.device_id !== deviceId) {
      return fail(409, 'device_mismatch', 'This code is already active on another device. Contact support to move it.', 'DEVICE_LIMIT', {
        deviceLimit: 1,
        devicesCount: 1,
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    return { ok: true, ...entitlement(row, deviceId) };
  });
}

/**
 * Full account/entitlement activation for POST /api/activate:
 * - Redeems code atomically (each code redeems once).
 * - If the email already has an active plan of the same type, extends from current expiry instead of overlapping.
 * - Enforces configurable multi-device limit (default 2) tracked in the devices table by device_hash.
 */
export function activatePass({ code, email, deviceId, deviceLabel = 'Web Browser' }) {
  const c = normalizeCodeInput(code);
  const digitsOnly = String(code ?? '').replace(/[\s-]/g, '');
  const resolvedCode = /^\d+$/.test(digitsOnly) ? digitsOnly : c;

  if (!isValidCodeFormat(resolvedCode)) {
    return fail(400, 'INVALID_CODE', 'Invalid activation code format. Check the code in your email.');
  }
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  if (!cleanDeviceId) {
    return fail(400, 'INVALID_DEVICE', 'Valid device identifier is required.');
  }
  deviceId = cleanDeviceId;

  const parsedEmail = email ? normalizeEmail(email) : { ok: true, value: '' };
  if (email && !parsedEmail.ok) {
    return fail(400, 'INVALID_EMAIL', parsedEmail.error || 'Invalid email address.');
  }

  return tx(() => {
    const row = get('SELECT * FROM codes WHERE code=?', resolvedCode);
    if (!row || row.status === 'available') {
      return fail(404, 'INVALID_CODE', 'This activation code is invalid.');
    }
    const rowPlan = PLANS[row.plan] || PLANS['1m'];
    if (row.status === 'revoked') {
      return fail(403, 'REVOKED', 'This activation code has been revoked.', 'REVOKED', {
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }

    const order = row.order_id ? get('SELECT email, customer_name FROM orders WHERE id=?', row.order_id) : null;
    const ownerEmail = parsedEmail.value || order?.email || null;
    const devHash = hashDevice(deviceId);
    const now = nowIso();
    const plan = PLANS[row.plan] || PLANS['1m'];

    // Case A: First-time redemption of an issued code
    if (row.status === 'issued') {
      let userId = ownerEmail || `code_${row.id}`;
      if (ownerEmail) {
        let user = get('SELECT * FROM users WHERE email=?', ownerEmail);
        if (!user) {
          const uid = `usr_${randomBytes(6).toString('hex')}`;
          run("INSERT INTO users(id, email, role, status, created_at) VALUES (?, ?, 'customer', 'active', ?)", uid, ownerEmail, now);
          user = get('SELECT * FROM users WHERE id=?', uid);
        }
        userId = user.id;
      }

      // Check if this user already has an active entitlement for the SAME plan -> extend from current ends_at
      const activeSamePlan = ownerEmail
        ? get(
            'SELECT * FROM entitlements WHERE user_id=? AND plan=? AND active=1 AND ends_at > ? ORDER BY ends_at DESC LIMIT 1',
            userId,
            row.plan,
            now
          )
        : null;

      let entId;
      let startsAt;
      let endsAt;
      let deviceLimit = config.defaultDeviceLimit;

      if (activeSamePlan) {
        startsAt = activeSamePlan.starts_at;
        endsAt = addMonths(new Date(activeSamePlan.ends_at), plan.months).toISOString();
        deviceLimit = activeSamePlan.device_limit || config.defaultDeviceLimit;
        run('UPDATE entitlements SET ends_at=?, code_id=? WHERE id=?', endsAt, row.id, activeSamePlan.id);
        entId = activeSamePlan.id;
      } else {
        startsAt = now;
        endsAt = addMonths(new Date(now), plan.months).toISOString();
        const ins = run(
          `INSERT INTO entitlements(user_id, order_id, code_id, plan, active, device_limit, starts_at, ends_at, created_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          userId,
          row.order_id || null,
          row.id,
          row.plan,
          deviceLimit,
          startsAt,
          endsAt,
          now
        );
        entId = Number(ins.lastInsertRowid);
      }

      run(
        "UPDATE codes SET status='redeemed', device_id=?, activated_at=?, expires_at=? WHERE id=?",
        deviceId,
        now,
        endsAt,
        row.id
      );

      run(
        `INSERT OR IGNORE INTO devices(entitlement_id, code_id, device_hash, device_label, last_seen, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        entId,
        row.id,
        devHash,
        String(deviceLabel || 'Web Browser').slice(0, 60),
        now,
        now
      );
      run('UPDATE devices SET last_seen=? WHERE entitlement_id=? AND device_hash=?', now, entId, devHash);

      const registeredDevices = all(
        'SELECT device_hash AS deviceHash, device_label AS label, last_seen AS lastSeen, created_at AS createdAt FROM devices WHERE entitlement_id=?',
        entId
      );

      audit('user', 'code_activated', row.order_id || null, {
        plan: row.plan,
        extended: !!activeSamePlan,
        entitlementId: entId,
      });

      return {
        ok: true,
        extended: !!activeSamePlan,
        ...entitlement(
          { id: row.id, plan: row.plan, activated_at: startsAt, expires_at: endsAt },
          deviceId,
          { v: 2, entitlementId: entId, deviceLimit, devices: registeredDevices, email: ownerEmail }
        ),
      };
    }

    // Case B: Code was ALREADY redeemed
    let ent = get('SELECT * FROM entitlements WHERE code_id=? AND active=1 ORDER BY ends_at DESC LIMIT 1', row.id);
    if (!ent && ownerEmail) {
      const user = get('SELECT id FROM users WHERE email=?', ownerEmail);
      if (user) {
        ent = get('SELECT * FROM entitlements WHERE user_id=? AND active=1 ORDER BY ends_at DESC LIMIT 1', user.id);
      }
    }

    const effectiveExpiresAt = ent?.ends_at || row.expires_at;
    if (!effectiveExpiresAt || isTimestampExpired(effectiveExpiresAt)) {
      return fail(410, 'EXPIRED', 'This VIP Pass has expired. Renew your plan to continue.', 'EXPIRED', {
        expiredAt: effectiveExpiresAt || null,
        plan: row.plan,
        planLabel: plan.label,
      });
    }

    if (ent) {
      if (ownerEmail) {
        const expectedUser = get('SELECT email FROM users WHERE id=?', ent.user_id);
        if (expectedUser?.email && expectedUser.email !== ownerEmail) {
          const cntRow = get('SELECT COUNT(*) AS cnt FROM devices WHERE entitlement_id=?', ent.id);
          return fail(409, 'ALREADY_USED', 'This activation code has already been redeemed by another account.', 'ALREADY_USED', {
            plan: row.plan,
            planLabel: plan.label,
            deviceLimit: ent.device_limit || config.defaultDeviceLimit,
            devicesCount: Number(cntRow?.cnt || 0),
          });
        }
      }

      const existingDev = get('SELECT * FROM devices WHERE entitlement_id=? AND device_hash=?', ent.id, devHash);
      const allDevs = all(
        'SELECT device_hash AS deviceHash, device_label AS label, last_seen AS lastSeen, created_at AS createdAt FROM devices WHERE entitlement_id=?',
        ent.id
      );
      const limit = ent.device_limit || config.defaultDeviceLimit;

      if (!existingDev && allDevs.length >= limit) {
        return fail(
          409,
          'DEVICE_LIMIT',
          `Device limit (${limit}) reached for this VIP Pass. Remove a device from your Account page to connect this one.`,
          'DEVICE_LIMIT',
          {
            deviceLimit: limit,
            devicesCount: allDevs.length,
            plan: row.plan,
            planLabel: plan.label,
          }
        );
      }

      if (!existingDev) {
        run(
          `INSERT INTO devices(entitlement_id, code_id, device_hash, device_label, last_seen, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          ent.id,
          row.id,
          devHash,
          String(deviceLabel || 'Web Browser').slice(0, 60),
          now,
          now
        );
      } else {
        run('UPDATE devices SET last_seen=? WHERE id=?', now, existingDev.id);
      }

      const freshDevs = all(
        'SELECT device_hash AS deviceHash, device_label AS label, last_seen AS lastSeen, created_at AS createdAt FROM devices WHERE entitlement_id=?',
        ent.id
      );

      return {
        ok: true,
        ...entitlement(
          { id: row.id, plan: row.plan, activated_at: ent.starts_at, expires_at: effectiveExpiresAt },
          deviceId,
          { v: 2, entitlementId: ent.id, deviceLimit: limit, devices: freshDevs, email: ownerEmail }
        ),
      };
    }

    // Legacy single-device redeemed code with no entitlement row
    if (row.device_id && row.device_id !== deviceId) {
      return fail(409, 'ALREADY_USED', 'This activation code has already been redeemed on another device.', 'ALREADY_USED', {
        deviceLimit: 1,
        devicesCount: 1,
        plan: row.plan,
        planLabel: plan.label,
      });
    }
    if (!row.device_id) {
      run('UPDATE codes SET device_id=? WHERE id=?', deviceId, row.id);
    }
    return {
      ok: true,
      ...entitlement({ ...row, device_id: deviceId }, deviceId, { email: ownerEmail }),
    };
  });
}

/** Called by the app on launch: is this token still good for this device? */
export function checkEntitlement({ token, deviceId }) {
  const p = verifyToken(token);
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  if (!p || !cleanDeviceId || p.dev !== hashDevice(cleanDeviceId)) {
    return fail(401, 'invalid_token', 'Invalid pass token', 'INVALID_CODE');
  }
  if (p.exp !== undefined && isTimestampExpired(Number(p.exp) * 1000)) {
    return fail(410, 'expired', 'This pass token has expired', 'EXPIRED');
  }
  deviceId = cleanDeviceId;

  if (
    (p.kind === 'daily' || p.kind === 'reward' || p.kind === 'sponsor_reward') &&
    getDeviceRevocationStatus(p.dev).revoked
  ) {
    return fail(403, 'device_revoked', 'Access for this device has been revoked due to policy limits.', 'REVOKED');
  }

  // 0. Daily Free TV Pass Token (kind: 'daily', tier: 'daily')
  if (p.kind === 'daily') {
    const dayStr = String(p.day || '').trim();
    if (!dayStr) {
      return fail(401, 'invalid_token', 'Invalid daily pass token', 'INVALID_CODE');
    }
    if (p.dayEndAt !== undefined && p.dayEndAt !== null) {
      const dayEndEval = evaluatePassExpiration(
        { dayEndAt: p.dayEndAt },
        { expiryFields: ['dayEndAt'], requireExpiry: true }
      );
      if (dayEndEval.missingExpiry || dayEndEval.invalidExpiry) {
        return fail(401, 'invalid_token', 'Invalid daily pass token', 'INVALID_CODE', {
          plan: 'daily',
          planLabel: 'Daily Free TV Pass',
        });
      }
      if (dayEndEval.expired) {
        return fail(410, 'expired', 'Your daily free TV pass has expired', 'EXPIRED', {
          expiredAt: typeof p.dayEndAt === 'string' ? p.dayEndAt : null,
          plan: 'daily',
          planLabel: 'Daily Free TV Pass',
        });
      }
    }
    const row = get('SELECT * FROM daily_passes WHERE device_hash=? AND day=?', p.dev, dayStr);
    if (
      !row ||
      isDailyPassExpired({ pass_expires_at: row.pass_expires_at }, Date.now(), { requireExpiry: true })
    ) {
      return fail(410, 'expired', 'Your daily free TV pass has expired', 'EXPIRED', {
        expiredAt: row?.pass_expires_at ? new Date(Number(row.pass_expires_at)).toISOString() : (typeof p.dayEndAt === 'string' ? p.dayEndAt : null),
        plan: 'daily',
        planLabel: 'Daily Free TV Pass',
      });
    }
    if (Number(row.ads_done || 0) <= 0 && Number(row.fail_grants_used || 0) <= 0) {
      return fail(403, 'not_active', 'Daily free pass is not active', 'REVOKED', {
        plan: 'daily',
        planLabel: 'Daily Free TV Pass',
      });
    }
    const expiresIso = new Date(Number(row.pass_expires_at)).toISOString();
    return {
      ok: true,
      kind: 'daily',
      tier: 'daily',
      active: false,
      hasDailyPass: true,
      plan: 'daily',
      planCode: 'daily',
      planLabel: 'Daily Free TV Pass',
      day: dayStr,
      dayEndAt: typeof p.dayEndAt === 'string' && p.dayEndAt ? p.dayEndAt : expiresIso,
      adsDone: Number(row.ads_done || 0),
      adsRequired: Number(p.req || 1),
      stage1At: row.stage1_at ? Number(row.stage1_at) : null,
      failGrantsUsed: Number(row.fail_grants_used || 0),
      expiresAt: expiresIso,
      unlocksVipChannels: false,
      token,
    };
  }

  // 1. Rewarded / Sponsor Reward 1-Hour VIP Grant Tokens
  if (p.kind === 'reward' || p.kind === 'sponsor_reward') {
    const grantId = Number(p.gid);
    if (!Number.isFinite(grantId) || grantId <= 0) {
      return fail(401, 'invalid_token', 'Invalid reward token', 'INVALID_CODE');
    }
    const resolvedPlan = p.plan === 'sponsor_reward' ? 'sponsor_reward' : 'reward1h';
    const grant = get('SELECT * FROM reward_grants WHERE id=? AND device_hash=?', grantId, p.dev);
    const grantEval = evaluatePassExpiration(grant, {
      expiryFields: ['expires_at'],
      requireExpiry: true,
      treatMissingAsExpired: false,
    });
    if (!grant || grantEval.revoked || (!grantEval.valid && !grantEval.expired)) {
      return fail(403, 'not_active', 'Reward pass is no longer active', 'REVOKED', {
        plan: resolvedPlan,
        planLabel: '1-Hour Free VIP (Reward)',
        deviceLimit: 1,
      });
    }
    if (grantEval.expired) {
      return fail(410, 'expired', 'Your 1-hour free VIP pass has expired', 'EXPIRED', {
        expiredAt: grant.expires_at,
        plan: resolvedPlan,
        planLabel: '1-Hour Free VIP (Reward)',
        deviceLimit: 1,
      });
    }
    return {
      ok: true,
      kind: 'reward',
      tier: 'reward',
      grantId: grant.id,
      active: true,
      plan: resolvedPlan,
      planCode: resolvedPlan,
      planLabel: '1-Hour Free VIP (Reward)',
      network: grant.network,
      months: 0,
      durationDays: 0,
      activatedAt: grant.granted_at,
      expiresAt: grant.expires_at,
      daysRemaining: 0,
      deviceLimit: 1,
      unlocksVipChannels: Boolean(config.rewards?.unlocksVipChannels ?? true),
      token,
    };
  }

  // 2. Paid VIP Activation Code & Multi-Device Entitlements
  const row = get('SELECT * FROM codes WHERE id=?', p.cid);
  const rowPlan = row ? PLANS[row.plan] || PLANS['1m'] : null;
  if (!row || row.status !== 'redeemed') {
    return fail(403, 'not_active', 'This pass is no longer active', 'REVOKED', row ? {
      plan: row.plan,
      planLabel: rowPlan?.label,
    } : null);
  }

  if (p.eid) {
    const ent = get('SELECT * FROM entitlements WHERE id=? AND active=1', p.eid);
    if (!ent) {
      return fail(403, 'not_active', 'This subscription is no longer active', 'REVOKED', {
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    const entLimit = ent.device_limit || config.defaultDeviceLimit;
    const entEval = evaluatePassExpiration(ent, { expiryFields: ['ends_at'], requireExpiry: false });
    if (entEval.expired) {
      return fail(410, 'expired', 'This pass has expired', 'EXPIRED', {
        expiredAt: ent.ends_at || row.expires_at,
        plan: row.plan,
        planLabel: rowPlan?.label,
        deviceLimit: entLimit,
      });
    }
    const devRow = get('SELECT id FROM devices WHERE entitlement_id=? AND device_hash=?', ent.id, p.dev);
    if (!devRow) {
      const cntRow = get('SELECT COUNT(*) AS cnt FROM devices WHERE entitlement_id=?', ent.id);
      return fail(403, 'device_removed', 'This device was removed from the account', 'DEVICE_LIMIT', {
        deviceLimit: entLimit,
        devicesCount: Number(cntRow?.cnt || 0),
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    run('UPDATE devices SET last_seen=? WHERE id=?', nowIso(), devRow.id);
    const devices = all(
      'SELECT device_hash AS deviceHash, device_label AS label, last_seen AS lastSeen, created_at AS createdAt FROM devices WHERE entitlement_id=?',
      ent.id
    );
    return {
      ok: true,
      ...entitlement(
        { id: row.id, plan: row.plan, activated_at: ent.starts_at, expires_at: ent.ends_at },
        deviceId,
        { v: 2, entitlementId: ent.id, deviceLimit: ent.device_limit, devices, email: p.email }
      ),
    };
  }

  if (row.device_id !== deviceId) {
    return fail(403, 'not_active', 'This pass is no longer active', 'DEVICE_LIMIT', {
      deviceLimit: 1,
      devicesCount: row.device_id ? 1 : 0,
      plan: row.plan,
      planLabel: rowPlan?.label,
    });
  }
  const codeEval = evaluatePassExpiration(row, { expiryFields: ['expires_at'], requireExpiry: false });
  if (codeEval.expired) {
    return fail(410, 'expired', 'This pass has expired', 'EXPIRED', {
      expiredAt: row.expires_at,
      plan: row.plan,
      planLabel: rowPlan?.label,
      deviceLimit: 1,
    });
  }
  return { ok: true, ...entitlement(row, deviceId) };
}

export function getEntitlementStatus({ token, deviceId }) {
  return checkEntitlement({ token, deviceId });
}

/**
 * Resolves the authoritative 4-tier state ('vip' | 'reward' | 'daily' | 'none') from verified tokens.
 * Tokens must match the provided deviceId hash and remain unexpired/unrevoked in SQLite.
 */
export function resolveRequestTier({ vipToken = '', dailyToken = '', deviceId = '' }) {
  const cleanVip = String(vipToken || '').trim();
  const cleanDaily = String(dailyToken || '').trim();
  let vipResult = null;
  let dailyResult = null;

  if (cleanVip) {
    vipResult = checkEntitlement({ token: cleanVip, deviceId });
    if (vipResult?.ok) {
      return {
        tier: vipResult.tier || (vipResult.kind === 'reward' ? 'reward' : vipResult.kind === 'daily' ? 'daily' : 'vip'),
        active: Boolean(vipResult.active),
        expiresAt: vipResult.expiresAt || null,
        entitlement: vipResult,
        vipFailure: null,
        dailyFailure: null,
      };
    }
  }

  if (cleanDaily) {
    dailyResult = checkEntitlement({ token: cleanDaily, deviceId });
    if (dailyResult?.ok && dailyResult.tier === 'daily') {
      return {
        tier: 'daily',
        active: false,
        expiresAt: dailyResult.expiresAt || null,
        entitlement: dailyResult,
        vipFailure: vipResult && !vipResult.ok ? vipResult : null,
        dailyFailure: null,
      };
    }
  }

  return {
    tier: 'none',
    active: false,
    expiresAt: null,
    entitlement: null,
    vipFailure: vipResult && !vipResult.ok ? vipResult : null,
    dailyFailure: dailyResult && !dailyResult.ok ? dailyResult : null,
  };
}

export function removeRegisteredDevice({ token, deviceHash, deviceId }) {
  const p = verifyToken(token);
  if (!p) return fail(401, 'invalid_token', 'Invalid session token');

  const cleanHash = typeof deviceHash === 'string' && /^[a-f0-9]{16,64}$/i.test(deviceHash.trim()) ? deviceHash.trim() : '';
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  const targetHash = cleanHash || (cleanDeviceId ? hashDevice(cleanDeviceId) : '');
  if (!targetHash) return fail(400, 'bad_request', 'Valid deviceHash or deviceId is required');

  if (p.eid) {
    const del = run('DELETE FROM devices WHERE entitlement_id=? AND device_hash=?', p.eid, targetHash);
    if (del.changes === 0) return fail(404, 'not_found', 'Device not found for this subscription');
    audit('user', 'device_removed', null, { entitlementId: p.eid, deviceHash: targetHash });
    const devices = all(
      'SELECT device_hash AS deviceHash, device_label AS label, last_seen AS lastSeen, created_at AS createdAt FROM devices WHERE entitlement_id=?',
      p.eid
    );
    return { ok: true, removed: targetHash, devices };
  }

  const row = get('SELECT * FROM codes WHERE id=?', p.cid);
  if (!row) return fail(404, 'not_found', 'Subscription not found');
  if (row.device_id && hashDevice(row.device_id) === targetHash) {
    run('UPDATE codes SET device_id=NULL WHERE id=?', row.id);
    audit('user', 'device_removed', row.order_id, { codeId: row.id });
    return { ok: true, removed: targetHash, devices: [] };
  }
  return fail(404, 'not_found', 'Device not found');
}

export function resetDevice(code, actor = 'admin') {
  const row = get('SELECT * FROM codes WHERE code=?', code);
  if (!row) return null;
  if (row.status === 'redeemed') {
    run('UPDATE codes SET device_id=NULL WHERE id=?', row.id);
    run('DELETE FROM devices WHERE code_id=?', row.id);
  }
  audit(actor, 'device_reset', row.order_id, { code: `…${code.slice(-3)}` });
  return get('SELECT * FROM codes WHERE id=?', row.id);
}

/**
 * Automatically claim a VIP pass that was activated by the 12-hour delayed trigger.
 * Enforces single-device lock on the first device that claims the order.
 */
export function claimOrderVip({ orderId, deviceId }) {
  const cleanOrderId = String(orderId ?? '').trim();
  if (!cleanOrderId) return fail(400, 'invalid_order', 'Order ID is required');
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  if (!cleanDeviceId) {
    return fail(400, 'invalid_device', 'Missing device identifier');
  }
  deviceId = cleanDeviceId;

  return tx(() => {
    const order = get('SELECT * FROM orders WHERE public_id=?', cleanOrderId);
    if (!order) return fail(404, 'not_found', 'Order not found');
    if (order.status !== 'verified' || !order.auto_activated_at || !order.code_id) {
      return fail(409, 'not_auto_activated', 'This order has not been automatically activated yet.');
    }

    const row = get('SELECT * FROM codes WHERE id=?', order.code_id);
    if (!row) return fail(404, 'not_found', 'VIP code record not found');
    const rowPlan = PLANS[row.plan] || PLANS['1m'];
    if (row.status === 'revoked') {
      return fail(403, 'revoked', 'This code has been disabled. Contact support.', 'REVOKED', {
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    if (row.status !== 'redeemed') {
      return fail(409, 'not_active', 'Pass is not active yet.', 'NOT_ACTIVE', {
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    if (isTimestampExpired(row.expires_at)) {
      return fail(410, 'expired', 'This pass has expired. Get a new VIP Pass to continue.', 'EXPIRED', {
        expiredAt: row.expires_at,
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }

    if (!row.device_id) {
      run('UPDATE codes SET device_id=? WHERE id=?', deviceId, row.id);
      audit('user', 'order_auto_claim', order.id, { plan: row.plan });
      return { ok: true, autoActivated: true, ...entitlement({ ...row, device_id: deviceId }, deviceId) };
    }
    if (row.device_id !== deviceId) {
      return fail(409, 'device_mismatch', 'This auto-activated VIP pass is already locked to another device.', 'DEVICE_LIMIT', {
        deviceLimit: 1,
        devicesCount: 1,
        plan: row.plan,
        planLabel: rowPlan?.label,
      });
    }
    return { ok: true, autoActivated: true, ...entitlement(row, deviceId) };
  });
}

export function computeOrderClaimProof(order) {
  if (!order || !order.public_id || !order.email || !order.created_at) return null;
  const input = `order-claim:${String(order.public_id).trim().toUpperCase()}:${String(order.email).trim().toLowerCase()}:${String(order.created_at)}`;
  return createHmac('sha256', config.tokenSecret).update(input).digest('hex');
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const bb = Buffer.from(b.trim().toLowerCase(), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * 1-tap instant VIP activation from the live checkout drawer once an order is verified,
 * authenticated by the cryptographic claimSecret issued to the submitting browser session.
 */
export function claimVerifiedOrderPass({ orderId, claimSecret, deviceId, deviceLabel = 'Web Browser' }) {
  const cleanOrderId = String(orderId ?? '').trim().toUpperCase();
  if (!cleanOrderId) return fail(400, 'invalid_order', 'Order ID is required.');
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  if (!cleanDeviceId) return fail(400, 'invalid_device', 'Missing device identifier.');

  const order = get('SELECT * FROM orders WHERE public_id=?', cleanOrderId);
  if (!order) return fail(404, 'not_found', 'Order not found.');

  const expectedProof = computeOrderClaimProof(order);
  if (!expectedProof || !safeHexEqual(String(claimSecret ?? ''), expectedProof)) {
    return fail(403, 'invalid_claim_secret', 'Browser checkout session proof could not be verified. Enter the code sent to your email.');
  }

  if (order.status !== 'verified' || !order.code_id) {
    return fail(409, 'not_verified', 'Payment is not verified yet.');
  }

  const codeRow = get('SELECT * FROM codes WHERE id=?', order.code_id);
  if (!codeRow) return fail(404, 'not_found', 'Assigned VIP pass code not found.');
  if (codeRow.status === 'revoked') {
    const rowPlan = PLANS[codeRow.plan] || PLANS['1m'];
    return fail(403, 'revoked', 'This code has been disabled. Contact support.', 'REVOKED', {
      plan: codeRow.plan,
      planLabel: rowPlan?.label,
    });
  }

  const result = activatePass({
    code: codeRow.code,
    email: order.email,
    deviceId: cleanDeviceId,
    deviceLabel,
  });

  if (!result.ok) {
    if (order.auto_activated_at && result.code === 'ALREADY_USED') {
      return claimOrderVip({ orderId: cleanOrderId, deviceId: cleanDeviceId });
    }
    return result;
  }

  audit('user', 'order_verified_instant_claim', order.id, { plan: order.plan, extended: Boolean(result.extended) });
  return {
    ...result,
    instantClaim: true,
    orderId: order.public_id,
  };
}

const DEVICE_HASH_RE = /^[a-f0-9]{16,64}$/i;

export function getDeviceBlacklistEntry(deviceHash) {
  const cleanHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  if (!DEVICE_HASH_RE.test(cleanHash)) return null;
  const row = get(
    `SELECT device_hash, reason, source, revoked_by, expires_at, blacklisted_at, lifted_at, metadata_json
     FROM blacklisted_devices
     WHERE device_hash = ? AND lifted_at IS NULL`,
    cleanHash
  );
  if (!row) return null;
  if (row.expires_at && isTimestampExpired(row.expires_at)) {
    return null;
  }
  return row;
}

export function isDeviceBlacklisted(deviceHash) {
  return Boolean(getDeviceBlacklistEntry(deviceHash));
}

export function expireOpenSessionsForDevice(deviceHash) {
  const cleanHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  if (!DEVICE_HASH_RE.test(cleanHash)) {
    return { expiredRewardSessions: 0, expiredDailySessions: 0 };
  }
  const rewardRes = run(
    `UPDATE reward_sessions SET status = 'expired' WHERE device_hash = ? AND status IN ('started', 'verified')`,
    cleanHash
  );
  const dailyRes = run(
    `UPDATE daily_ad_sessions SET status = 'expired' WHERE device_hash = ? AND status = 'started'`,
    cleanHash
  );
  return {
    expiredRewardSessions: Number(rewardRes.changes || 0),
    expiredDailySessions: Number(dailyRes.changes || 0),
  };
}

export function getDeviceRevocationStatus(deviceHash) {
  const cleanHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  if (!DEVICE_HASH_RE.test(cleanHash)) {
    return {
      revoked: false,
      blacklisted: false,
      reason: null,
      source: null,
      expiresAt: null,
      blacklistedAt: null,
      viaGrantRevocation: false,
    };
  }
  const entry = getDeviceBlacklistEntry(cleanHash);
  if (entry) {
    return {
      revoked: true,
      blacklisted: true,
      reason: entry.reason || 'policy_violation',
      source: entry.source || 'admin',
      expiresAt: entry.expires_at || null,
      blacklistedAt: entry.blacklisted_at || null,
      viaGrantRevocation: false,
    };
  }
  const revokedGrant = get(
    `SELECT revoked_at FROM reward_grants
     WHERE device_hash = ? AND revoked_at IS NOT NULL
     ORDER BY id DESC LIMIT 1`,
    cleanHash
  );
  if (revokedGrant?.revoked_at) {
    const liftedEntry = get(
      `SELECT lifted_at FROM blacklisted_devices
       WHERE device_hash = ? AND lifted_at IS NOT NULL
       ORDER BY lifted_at DESC LIMIT 1`,
      cleanHash
    );
    const revokedMs = parseTimestampMs(revokedGrant.revoked_at);
    const liftedMs = liftedEntry?.lifted_at ? parseTimestampMs(liftedEntry.lifted_at) : NaN;
    const isLiftedAfterRevocation =
      Number.isFinite(liftedMs) && (!Number.isFinite(revokedMs) || isTimestampExpired(revokedMs, liftedMs));
    if (!isLiftedAfterRevocation) {
      return {
        revoked: true,
        blacklisted: false,
        reason: 'grant_revoked',
        source: 'grant',
        expiresAt: null,
        blacklistedAt: revokedGrant.revoked_at,
        viaGrantRevocation: true,
      };
    }
  }
  return {
    revoked: false,
    blacklisted: false,
    reason: null,
    source: null,
    expiresAt: null,
    blacklistedAt: null,
    viaGrantRevocation: false,
  };
}

/**
 * @param {{ deviceHash: string, reason?: string, source?: string, revokedBy?: string | null, expiresAt?: string | null, metadata?: any }} [opts]
 */
export function blacklistDevice({
  deviceHash,
  reason = 'policy_violation',
  source = 'admin',
  revokedBy = null,
  expiresAt = null,
  metadata = null,
} = {}) {
  const cleanHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  if (!DEVICE_HASH_RE.test(cleanHash)) {
    throw new TypeError('Valid deviceHash (16-64 hex characters) is required');
  }
  const cleanReason =
    String(reason || 'policy_violation')
      .replace(/[\r\n\t\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, ' ')
      .trim()
      .slice(0, 200) || 'policy_violation';
  const cleanSource =
    String(source || 'admin')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 32) || 'admin';
  const cleanActor = revokedBy ? String(revokedBy).replace(/[\r\n\0]/g, '').trim().slice(0, 64) : null;
  const cleanExpiresAt = expiresAt ? new Date(expiresAt).toISOString() : null;
  const metaStr = metadata ? JSON.stringify(metadata).slice(0, 1024) : null;
  const nowStr = nowIso();
  const nowMs = Date.now();

  return tx(() => {
    const grantRes = run(
      `UPDATE reward_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE device_hash = ?`,
      nowStr,
      cleanHash
    );
    const expiredSessions = expireOpenSessionsForDevice(cleanHash);
    const dailyRes = run(
      `UPDATE daily_passes SET pass_expires_at = 0, updated_at = ? WHERE device_hash = ? AND (pass_expires_at IS NULL OR pass_expires_at > 0)`,
      nowMs,
      cleanHash
    );
    run(
      `INSERT INTO blacklisted_devices(
         device_hash, reason, source, revoked_by, expires_at, blacklisted_at, lifted_at, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(device_hash) DO UPDATE SET
         reason = excluded.reason,
         source = excluded.source,
         revoked_by = excluded.revoked_by,
         expires_at = excluded.expires_at,
         blacklisted_at = excluded.blacklisted_at,
         lifted_at = NULL,
         metadata_json = excluded.metadata_json`,
      cleanHash,
      cleanReason,
      cleanSource,
      cleanActor,
      cleanExpiresAt,
      nowStr,
      metaStr
    );
    audit(cleanActor || cleanSource, 'device_blacklisted', null, {
      deviceHash: cleanHash,
      reason: cleanReason,
      source: cleanSource,
      expiresAt: cleanExpiresAt,
      revokedGrants: Number(grantRes.changes || 0),
    });
    return {
      deviceHash: cleanHash,
      reason: cleanReason,
      source: cleanSource,
      expiresAt: cleanExpiresAt,
      blacklistedAt: nowStr,
      revokedGrants: Number(grantRes.changes || 0),
      revokedDailyPasses: Number(dailyRes.changes || 0),
      expiredRewardSessions: expiredSessions.expiredRewardSessions,
      expiredDailySessions: expiredSessions.expiredDailySessions,
    };
  });
}

export function unblacklistDevice(deviceHash, actor = 'admin') {
  const cleanHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  if (!DEVICE_HASH_RE.test(cleanHash)) {
    throw new TypeError('Valid deviceHash (16-64 hex characters) is required');
  }
  const nowStr = nowIso();
  return tx(() => {
    const res = run(
      `UPDATE blacklisted_devices SET lifted_at = ? WHERE device_hash = ? AND lifted_at IS NULL`,
      nowStr,
      cleanHash
    );
    const lifted = Number(res.changes || 0);
    if (lifted > 0) {
      audit(String(actor || 'admin').slice(0, 64), 'device_unblacklisted', null, { deviceHash: cleanHash });
    }
    return { deviceHash: cleanHash, lifted, liftedAt: lifted > 0 ? nowStr : null };
  });
}

let lastRewardArtifactCleanupMs = 0;

function expireStaleSessionRecord(
  session,
  {
    tableName,
    activeStatuses,
    terminalStatuses,
    requirePositiveTimestamp = false,
    maxAgeMs = 10 * 60_000,
    nowMs = Date.now(),
  }
) {
  if (!session || typeof session !== 'object') {
    return {
      status: '',
      alreadyUsed: false,
      isExpiredStatus: false,
      expired: false,
      invalidated: false,
      createdMs: NaN,
      elapsedMs: NaN,
      expiresAtMs: NaN,
    };
  }
  const evaluation = validateSessionStatus(session, {
    maxAgeMs,
    nowMs,
    activeStatuses,
    terminalStatuses,
    requirePositiveTimestamp,
  });
  let invalidated = false;
  if (evaluation.shouldInvalidate && session.id !== undefined && session.id !== null) {
    const placeholders = activeStatuses.map(() => '?').join(', ');
    const updateRes = run(
      `UPDATE ${tableName} SET status = 'expired' WHERE id = ? AND status IN (${placeholders})`,
      session.id,
      ...activeStatuses
    );
    invalidated = Number(updateRes?.changes || 0) > 0;
  }
  return {
    status: evaluation.status,
    alreadyUsed: evaluation.isAlreadyUsed,
    isExpiredStatus: evaluation.isExpiredStatus,
    expired: evaluation.isExpired,
    invalidated,
    createdMs: evaluation.createdMs,
    elapsedMs: evaluation.elapsedMs,
    expiresAtMs: evaluation.expiresAtMs,
  };
}

export function expireStaleRewardSessionIfNeeded(
  session,
  { maxAgeMs = 10 * 60_000, nowMs = Date.now() } = {}
) {
  return expireStaleSessionRecord(session, {
    tableName: 'reward_sessions',
    activeStatuses: ['started', 'verified'],
    terminalStatuses: ['claimed'],
    requirePositiveTimestamp: false,
    maxAgeMs,
    nowMs,
  });
}

export function expireStaleDailySessionIfNeeded(
  session,
  { maxAgeMs = 10 * 60_000, nowMs = Date.now() } = {}
) {
  return expireStaleSessionRecord(session, {
    tableName: 'daily_ad_sessions',
    activeStatuses: ['started'],
    terminalStatuses: ['completed'],
    requirePositiveTimestamp: true,
    maxAgeMs,
    nowMs,
  });
}

/**
 * @param {{ deviceHash: string, ipHash?: string | null, rewardsCfg?: Record<string, any>, rewardEnabled?: boolean, activeVip?: boolean, nowMs?: number }} [opts]
 */
export function evaluateRewardDeviceEligibility({
  deviceHash,
  ipHash = null,
  rewardsCfg = {},
  rewardEnabled = true,
  activeVip = false,
  nowMs = Date.now(),
} = {}) {
  const cleanDevHash = typeof deviceHash === 'string' ? deviceHash.trim().toLowerCase() : '';
  const cleanIpHash = typeof ipHash === 'string' && ipHash.trim() ? ipHash.trim().toLowerCase() : null;
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nowStr = new Date(safeNowMs).toISOString();
  const dayAgoIso = new Date(safeNowMs - 86_400_000).toISOString();

  const maxPerDevicePerDay = Math.max(1, Number(rewardsCfg?.maxPerDevicePerDay || 3));
  const maxPerIpPerDay = Math.max(1, Number(rewardsCfg?.maxPerIpPerDay || 6));
  const cooldownSettingMins = Math.max(0, Number(rewardsCfg?.cooldownMinutes ?? 180));

  const blacklistEntry = getDeviceBlacklistEntry(cleanDevHash);
  const revocation = getDeviceRevocationStatus(cleanDevHash);
  const isRevoked = Boolean(revocation.revoked);

  const activeGrant = isRevoked
    ? undefined
    : get(
        `SELECT id, network, granted_at, expires_at FROM reward_grants
         WHERE device_hash = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY id DESC LIMIT 1`,
        cleanDevHash,
        nowStr
      );

  const latestGrant = get(
    `SELECT expires_at, revoked_at FROM reward_grants
     WHERE device_hash = ? ORDER BY id DESC LIMIT 1`,
    cleanDevHash
  );

  const devDayRow = get(
    `SELECT COUNT(*) AS cnt FROM reward_grants WHERE device_hash = ? AND granted_at >= ?`,
    cleanDevHash,
    dayAgoIso
  );
  const ipDayRow = cleanIpHash
    ? get(
        `SELECT COUNT(*) AS cnt FROM reward_grants WHERE ip_hash = ? AND granted_at >= ?`,
        cleanIpHash,
        dayAgoIso
      )
    : { cnt: 0 };

  const devCountToday = Number(devDayRow?.cnt || 0);
  const ipCountToday = Number(ipDayRow?.cnt || 0);
  const remainingToday = Math.max(0, maxPerDevicePerDay - devCountToday);

  let cooldownMinutes = 0;
  let availableAt = null;
  if (!activeGrant && latestGrant && !latestGrant.revoked_at && !isRevoked) {
    const cooldownMs = cooldownSettingMins * 60_000;
    const availMs = parseTimestampMs(latestGrant.expires_at) + cooldownMs;
    const remCooldownSec = Number.isFinite(availMs) ? getRemainingTimestampSeconds(availMs, safeNowMs) : 0;
    if (cooldownMs > 0 && Number.isFinite(availMs) && !isTimestampExpired(availMs, safeNowMs)) {
      cooldownMinutes = Math.max(1, Math.ceil(remCooldownSec / 60));
      availableAt = new Date(availMs).toISOString();
    }
  }

  let eligible = true;
  let reason = null;
  if (isRevoked) {
    eligible = false;
    reason = 'device_revoked';
  } else if (activeVip || activeGrant) {
    eligible = false;
    reason = 'vip_active';
  } else if (!rewardEnabled) {
    eligible = false;
    reason = 'reward_disabled';
  } else if (cooldownMinutes > 0) {
    eligible = false;
    reason = 'reward_cooldown';
  } else if (remainingToday <= 0) {
    eligible = false;
    reason = 'device_daily_cap';
  } else if (cleanIpHash && ipCountToday >= maxPerIpPerDay) {
    eligible = false;
    reason = 'ip_daily_cap';
  }

  return {
    eligible,
    reason,
    isRevoked,
    revocation,
    blacklistEntry,
    activeVip: Boolean(activeVip),
    activeGrant: activeGrant || null,
    latestGrant: latestGrant || null,
    cooldownMinutes,
    availableAt,
    devCountToday,
    ipCountToday,
    remainingToday,
    maxPerDevicePerDay,
    maxPerIpPerDay,
  };
}

export function cleanupExpiredRewardArtifacts({
  nowMs = Date.now(),
  retentionDays = 7,
  artifactRetentionDays = 90,
} = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeRetentionDays = Math.max(1, Math.min(90, Number.parseInt(String(retentionDays), 10) || 7));
  const safeArtifactRetentionDays = Math.max(
    safeRetentionDays,
    Math.min(365, Number.parseInt(String(artifactRetentionDays), 10) || 90)
  );
  const nowStr = new Date(safeNowMs).toISOString();
  const sessionExpiryCutoffIso = new Date(safeNowMs - 10 * 60_000).toISOString();
  const sessionExpiryCutoffMs = safeNowMs - 10 * 60_000;
  const pruneCutoffIso = new Date(safeNowMs - safeRetentionDays * 86_400_000).toISOString();
  const pruneCutoffMs = safeNowMs - safeRetentionDays * 86_400_000;
  const artifactCutoffIso = new Date(safeNowMs - safeArtifactRetentionDays * 86_400_000).toISOString();
  const artifactCutoffMs = safeNowMs - safeArtifactRetentionDays * 86_400_000;

  const stats = tx(() => {
    const liftedRes = run(
      `UPDATE blacklisted_devices
       SET lifted_at = COALESCE(lifted_at, ?)
       WHERE lifted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
      nowStr,
      nowStr
    );

    const staleRewardSessionsRes = run(
      `UPDATE reward_sessions
       SET status = 'expired'
       WHERE status IN ('started', 'verified') AND created_at <= ?`,
      sessionExpiryCutoffIso
    );

    const staleDailySessionsRes = run(
      `UPDATE daily_ad_sessions
       SET status = 'expired'
       WHERE status = 'started' AND created_at <= ?`,
      sessionExpiryCutoffMs
    );

    const expiredDailyPassesRes = run(
      `UPDATE daily_passes
       SET pass_expires_at = 0, updated_at = ?
       WHERE pass_expires_at > 0 AND pass_expires_at <= ?`,
      safeNowMs,
      safeNowMs
    );

    const revokedGrantSyncRes = run(
      `UPDATE reward_grants
       SET revoked_at = COALESCE(revoked_at, ?)
       WHERE revoked_at IS NULL
         AND device_hash IN (
           SELECT device_hash FROM blacklisted_devices
           WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         )`,
      nowStr,
      nowStr
    );

    const blacklistedRewardSessionsRes = run(
      `UPDATE reward_sessions
       SET status = 'expired'
       WHERE status IN ('started', 'verified')
         AND device_hash IN (
           SELECT device_hash FROM blacklisted_devices
           WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         )`,
      nowStr
    );

    const blacklistedDailySessionsRes = run(
      `UPDATE daily_ad_sessions
       SET status = 'expired'
       WHERE status = 'started'
         AND device_hash IN (
           SELECT device_hash FROM blacklisted_devices
           WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         )`,
      nowStr
    );

    const blacklistedDailyPassRes = run(
      `UPDATE daily_passes
       SET pass_expires_at = 0, updated_at = ?
       WHERE (pass_expires_at IS NULL OR pass_expires_at > 0)
         AND device_hash IN (
           SELECT device_hash FROM blacklisted_devices
           WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         )`,
      safeNowMs,
      nowStr
    );

    const prunedRewardSessionsRes = run(
      `DELETE FROM reward_sessions WHERE status = 'expired' AND created_at < ?`,
      pruneCutoffIso
    );

    const prunedDailySessionsRes = run(
      `DELETE FROM daily_ad_sessions WHERE status = 'expired' AND created_at < ?`,
      pruneCutoffMs
    );

    const prunedClaimedRewardSessionsRes = run(
      `DELETE FROM reward_sessions WHERE status = 'claimed' AND created_at < ?`,
      artifactCutoffIso
    );

    const prunedCompletedDailySessionsRes = run(
      `DELETE FROM daily_ad_sessions WHERE status = 'completed' AND created_at < ?`,
      artifactCutoffMs
    );

    const prunedOldGrantsRes = run(
      `DELETE FROM reward_grants
       WHERE expires_at < ?
         AND granted_at < ?
         AND (revoked_at IS NULL OR revoked_at < ?)`,
      artifactCutoffIso,
      artifactCutoffIso,
      artifactCutoffIso
    );

    const prunedOldDailyPassesRes = run(
      `DELETE FROM daily_passes
       WHERE updated_at < ?
         AND (last_fail_grant_at IS NULL OR last_fail_grant_at < ?)`,
      artifactCutoffMs,
      artifactCutoffMs
    );

    const prunedLiftedBlacklistsRes = run(
      `DELETE FROM blacklisted_devices
       WHERE lifted_at IS NOT NULL
         AND lifted_at < ?
         AND device_hash NOT IN (SELECT DISTINCT device_hash FROM reward_grants)`,
      artifactCutoffIso
    );

    return {
      autoLiftedBans: Number(liftedRes.changes || 0),
      expiredRewardSessions: Number(staleRewardSessionsRes.changes || 0),
      expiredDailySessions: Number(staleDailySessionsRes.changes || 0),
      expiredDailyPasses: Number(expiredDailyPassesRes.changes || 0),
      revokedLingeringGrants: Number(revokedGrantSyncRes.changes || 0),
      expiredBlacklistedSessions:
        Number(blacklistedRewardSessionsRes.changes || 0) + Number(blacklistedDailySessionsRes.changes || 0),
      invalidatedBlacklistedDailyPasses: Number(blacklistedDailyPassRes.changes || 0),
      prunedOldSessions:
        Number(prunedRewardSessionsRes.changes || 0) + Number(prunedDailySessionsRes.changes || 0),
      prunedOldArtifacts:
        Number(prunedClaimedRewardSessionsRes.changes || 0) +
        Number(prunedCompletedDailySessionsRes.changes || 0) +
        Number(prunedOldGrantsRes.changes || 0) +
        Number(prunedOldDailyPassesRes.changes || 0) +
        Number(prunedLiftedBlacklistsRes.changes || 0),
      ranAt: nowStr,
    };
  });

  lastRewardArtifactCleanupMs = Math.max(lastRewardArtifactCleanupMs, safeNowMs);
  return stats;
}

export function maybeCleanupExpiredRewardArtifacts({
  minIntervalMs = 5 * 60_000,
  nowMs = Date.now(),
  retentionDays = 7,
  artifactRetentionDays = 90,
} = {}) {
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const interval = Math.max(10_000, Number(minIntervalMs) || 5 * 60_000);
  if (lastRewardArtifactCleanupMs > 0 && !isTimestampExpired(lastRewardArtifactCleanupMs + interval, safeNowMs)) {
    return null;
  }
  return cleanupExpiredRewardArtifacts({ nowMs: safeNowMs, retentionDays, artifactRetentionDays });
}

export function listBlacklistedDevices({ activeOnly = true, limit = 50 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 50));
  const nowStr = nowIso();
  if (activeOnly) {
    return all(
      `SELECT device_hash AS deviceHash, reason, source, revoked_by AS revokedBy,
              expires_at AS expiresAt, blacklisted_at AS blacklistedAt
       FROM blacklisted_devices
       WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY blacklisted_at DESC LIMIT ?`,
      nowStr,
      safeLimit
    );
  }
  return all(
    `SELECT device_hash AS deviceHash, reason, source, revoked_by AS revokedBy,
            expires_at AS expiresAt, blacklisted_at AS blacklistedAt, lifted_at AS liftedAt
     FROM blacklisted_devices
     ORDER BY blacklisted_at DESC LIMIT ?`,
    safeLimit
  );
}


