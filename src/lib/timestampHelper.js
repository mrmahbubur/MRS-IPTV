/**
 * Shared Timestamp, Pass & Session Expiration Utilities
 * Pure ESM JavaScript so both Node backend scripts (plain Node & tsx)
 * and Vite/TypeScript frontend modules share identical expiration & status logic.
 */

const NUMERIC_TIMESTAMP_RE = /^\d{10,16}$/;
const DEFAULT_SESSION_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_PASS_EXPIRY_FIELDS = [
  'expiresAt',
  'expiryDate',
  'dayEndAt',
  'expires_at',
  'ends_at',
  'pass_expires_at',
];

export function parseTimestampMs(tsOrIso) {
  if (tsOrIso === null || tsOrIso === undefined || tsOrIso === '') {
    return NaN;
  }
  if (typeof tsOrIso === 'number') {
    return Number.isFinite(tsOrIso) ? tsOrIso : NaN;
  }
  if (tsOrIso instanceof Date) {
    const ms = tsOrIso.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof tsOrIso === 'string') {
    const trimmed = tsOrIso.trim();
    if (!trimmed) return NaN;
    const parsed = NUMERIC_TIMESTAMP_RE.test(trimmed)
      ? Number.parseInt(trimmed, 10)
      : Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

export function isTimestampExpired(tsOrIso, nowMs = Date.now()) {
  const parsed = parseTimestampMs(tsOrIso);
  if (!Number.isFinite(parsed)) return false;
  const refNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return parsed <= refNow;
}

export function getRemainingTimestampSeconds(tsOrIso, nowMs = Date.now()) {
  const targetMs = parseTimestampMs(tsOrIso);
  if (!Number.isFinite(targetMs)) return 0;
  const refNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const diffMs = targetMs - refNow;
  if (diffMs <= 0) return 0;
  return Math.max(0, Math.floor(diffMs / 1000));
}

export function evaluateSessionExpiration(createdAt, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const safeNowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const rawMaxAge = Number(opts.maxAgeMs);
  const maxAgeMs =
    Number.isFinite(rawMaxAge) && rawMaxAge >= 0 ? rawMaxAge : DEFAULT_SESSION_MAX_AGE_MS;
  const requirePositiveTimestamp = Boolean(opts.requirePositiveTimestamp);
  const expiredStatus = String(opts.expiredStatus || 'expired').trim().toLowerCase();
  const normalizedStatus =
    typeof opts.status === 'string' ? opts.status.trim().toLowerCase() : '';
  const terminalStatuses = Array.isArray(opts.terminalStatuses)
    ? opts.terminalStatuses.map((s) => String(s).trim().toLowerCase())
    : ['completed', 'claimed'];
  const activeStatuses = Array.isArray(opts.activeStatuses)
    ? opts.activeStatuses.map((s) => String(s).trim().toLowerCase())
    : null;

  const rawCreatedMs = parseTimestampMs(createdAt);
  const hasValidCreated =
    Number.isFinite(rawCreatedMs) && (!requirePositiveTimestamp || rawCreatedMs > 0);
  const createdMs = hasValidCreated ? rawCreatedMs : NaN;
  const elapsedMs = hasValidCreated ? safeNowMs - createdMs : NaN;
  const expiresAtMs = hasValidCreated ? createdMs + maxAgeMs : NaN;
  const isExpiredStatus = Boolean(normalizedStatus && normalizedStatus === expiredStatus);
  const isTerminalDone = Boolean(
    normalizedStatus && terminalStatuses.indexOf(normalizedStatus) !== -1
  );
  const isStale = !hasValidCreated || elapsedMs > maxAgeMs;
  const isActiveStatus =
    !activeStatuses || (normalizedStatus !== '' && activeStatuses.indexOf(normalizedStatus) !== -1);
  const shouldInvalidate = !isExpiredStatus && !isTerminalDone && isStale && isActiveStatus;
  const expired = isExpiredStatus || (!isTerminalDone && isStale);

  return {
    expired,
    isStale,
    isExpiredStatus,
    shouldInvalidate,
    createdMs,
    elapsedMs,
    expiresAtMs,
  };
}

export function validateSessionStatus(session, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!session || typeof session !== 'object') {
    return {
      status: '',
      isAlreadyUsed: false,
      isExpired: false,
      isExpiredStatus: false,
      isStale: false,
      shouldInvalidate: false,
      valid: false,
      createdMs: NaN,
      elapsedMs: NaN,
      expiresAtMs: NaN,
    };
  }
  const normalizedStatus =
    typeof session.status === 'string' ? session.status.trim().toLowerCase() : '';
  const terminalStatuses = Array.isArray(opts.terminalStatuses)
    ? opts.terminalStatuses.map((s) => String(s).trim().toLowerCase())
    : ['completed', 'claimed'];
  const activeStatuses = Array.isArray(opts.activeStatuses)
    ? opts.activeStatuses.map((s) => String(s).trim().toLowerCase())
    : ['started', 'verified'];
  const createdAt =
    session.created_at !== undefined ? session.created_at : session.createdAt;
  const evaluation = evaluateSessionExpiration(createdAt, {
    ...opts,
    status: normalizedStatus,
    activeStatuses,
    terminalStatuses,
  });
  const isAlreadyUsed = Boolean(
    normalizedStatus && terminalStatuses.indexOf(normalizedStatus) !== -1
  );
  const isActiveStatus =
    !activeStatuses ||
    (normalizedStatus !== '' && activeStatuses.indexOf(normalizedStatus) !== -1);
  const valid = !isAlreadyUsed && !evaluation.expired && isActiveStatus;

  return {
    status: normalizedStatus,
    isAlreadyUsed,
    isExpired: evaluation.expired,
    isExpiredStatus: evaluation.isExpiredStatus,
    isStale: evaluation.isStale,
    shouldInvalidate: evaluation.shouldInvalidate,
    valid,
    createdMs: evaluation.createdMs,
    elapsedMs: evaluation.elapsedMs,
    expiresAtMs: evaluation.expiresAtMs,
  };
}

export function evaluatePassExpiration(record, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const safeNowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return {
      valid: false,
      expired: false,
      revoked: false,
      inactive: false,
      missingExpiry: true,
      invalidExpiry: false,
      status: '',
      expiresAtRaw: null,
      expiresAtMs: NaN,
      remainingSeconds: 0,
      reason: 'malformed',
    };
  }

  const rawStatus = record.status !== undefined ? record.status : record.rewardStatus;
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  const expiryFields = Array.isArray(opts.expiryFields)
    ? opts.expiryFields
    : DEFAULT_PASS_EXPIRY_FIELDS;

  let expiresAtRaw = null;
  for (let i = 0; i < expiryFields.length; i++) {
    const val = record[expiryFields[i]];
    if (val !== undefined && val !== null && val !== '') {
      expiresAtRaw = val;
      break;
    }
  }

  const parsedExpMs = expiresAtRaw !== null ? parseTimestampMs(expiresAtRaw) : NaN;
  const hasParsedExp = Number.isFinite(parsedExpMs);
  const remainingSeconds = hasParsedExp
    ? getRemainingTimestampSeconds(parsedExpMs, safeNowMs)
    : 0;

  if (
    record.revoked === true ||
    Boolean(record.revoked_at) ||
    status === 'revoked' ||
    (!opts.ignoreActiveFalse && (record.active === false || record.isActive === false))
  ) {
    return {
      valid: false,
      expired: false,
      revoked: true,
      inactive: false,
      missingExpiry: expiresAtRaw === null,
      invalidExpiry: expiresAtRaw !== null && !hasParsedExp,
      status,
      expiresAtRaw,
      expiresAtMs: parsedExpMs,
      remainingSeconds: 0,
      reason: 'revoked',
    };
  }

  if (status === 'expired') {
    return {
      valid: false,
      expired: true,
      revoked: false,
      inactive: false,
      missingExpiry: expiresAtRaw === null,
      invalidExpiry: expiresAtRaw !== null && !hasParsedExp,
      status,
      expiresAtRaw,
      expiresAtMs: parsedExpMs,
      remainingSeconds: 0,
      reason: 'expired',
    };
  }

  if (expiresAtRaw === null) {
    if (opts.requireExpiry) {
      return {
        valid: false,
        expired: Boolean(opts.treatMissingAsExpired),
        revoked: false,
        inactive: !opts.treatMissingAsExpired,
        missingExpiry: true,
        invalidExpiry: false,
        status,
        expiresAtRaw: null,
        expiresAtMs: NaN,
        remainingSeconds: 0,
        reason: opts.treatMissingAsExpired ? 'expired' : 'missing_expiry',
      };
    }
    return {
      valid: true,
      expired: false,
      revoked: false,
      inactive: false,
      missingExpiry: true,
      invalidExpiry: false,
      status,
      expiresAtRaw: null,
      expiresAtMs: NaN,
      remainingSeconds: 0,
      reason: null,
    };
  }

  if (!hasParsedExp || (opts.requirePositiveExpiry && parsedExpMs <= 0)) {
    return {
      valid: false,
      expired: Boolean(opts.treatInvalidAsExpired),
      revoked: false,
      inactive: !opts.treatInvalidAsExpired,
      missingExpiry: false,
      invalidExpiry: true,
      status,
      expiresAtRaw,
      expiresAtMs: NaN,
      remainingSeconds: 0,
      reason: opts.treatInvalidAsExpired ? 'expired' : 'invalid_expiry',
    };
  }

  if (isTimestampExpired(parsedExpMs, safeNowMs)) {
    return {
      valid: false,
      expired: true,
      revoked: false,
      inactive: false,
      missingExpiry: false,
      invalidExpiry: false,
      status,
      expiresAtRaw,
      expiresAtMs: parsedExpMs,
      remainingSeconds: 0,
      reason: 'expired',
    };
  }

  return {
    valid: true,
    expired: false,
    revoked: false,
    inactive: false,
    missingExpiry: false,
    invalidExpiry: false,
    status,
    expiresAtRaw,
    expiresAtMs: parsedExpMs,
    remainingSeconds,
    reason: null,
  };
}

export function isDailyPassExpired(pass, nowMs = Date.now(), options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!pass || typeof pass !== 'object' || Array.isArray(pass)) {
    return true;
  }

  const evalRes = evaluatePassExpiration(pass, {
    nowMs: safeNowMs,
    ignoreActiveFalse: true,
    expiryFields: ['expiresAt', 'dayEndAt', 'pass_expires_at'],
    requireExpiry: Boolean(opts.requireExpiry),
    treatMissingAsExpired: Boolean(opts.requireExpiry),
    requirePositiveExpiry: pass.pass_expires_at !== undefined && pass.pass_expires_at !== null,
    treatInvalidAsExpired: Boolean(opts.requireExpiry || pass.pass_expires_at !== undefined),
  });
  if (!evalRes.valid) return true;

  // Enforce expiration if either expiresAt or dayEndAt is present and past due
  if (pass.expiresAt && isTimestampExpired(pass.expiresAt, safeNowMs)) return true;
  if (pass.dayEndAt && isTimestampExpired(pass.dayEndAt, safeNowMs)) return true;
  if (
    pass.pass_expires_at !== undefined &&
    pass.pass_expires_at !== null &&
    (Number(pass.pass_expires_at) <= 0 || isTimestampExpired(Number(pass.pass_expires_at), safeNowMs))
  ) {
    return true;
  }
  return false;
}
