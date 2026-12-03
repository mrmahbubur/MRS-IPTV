/**
 * Shared Timestamp & Session Expiration Utilities
 * Pure ESM JavaScript so both Node backend scripts (plain Node & tsx)
 * and Vite/TypeScript frontend modules share identical timestamp/expiry logic.
 */

const NUMERIC_TIMESTAMP_RE = /^\d{10,16}$/;
const DEFAULT_SESSION_MAX_AGE_MS = 10 * 60 * 1000;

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
