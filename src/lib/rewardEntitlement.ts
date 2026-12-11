/**
 * Unified Reward & VIP Entitlement Helpers (TypeScript / React)
 * Consolidates reward-vs-paid-VIP detection, record/ad validation, and expired/revoked
 * session/credential cleanup across mrsVip.ts, codes.ts, adSystem.ts, and App.tsx,
 * delegating to window.MRS_ENTITLEMENT overrides when available.
 */

import { isSafeMonetagZoneUrl, sanitizeMonetagZoneIdStrict } from './monetagConfig';
import {
  evaluatePassExpiration as baseEvaluatePassExpiration,
  evaluateSessionExpiration as baseEvaluateSessionExpiration,
  getRemainingTimestampSeconds as baseGetRemainingTimestampSeconds,
  isDailyPassExpired as baseIsDailyPassExpired,
  isTimestampExpired as baseIsTimestampExpired,
  parseTimestampMs as baseParseTimestampMs,
  validateSessionStatus as baseValidateSessionStatus,
  type PassExpirationEvaluation,
  type PassExpirationOptions,
  type SessionExpirationEvaluation,
  type SessionExpirationOptions,
  type SessionStatusValidationResult,
} from './timestampHelper';

export const ENTITLEMENT_STORAGE_KEYS = {
  entitlement: 'mrs_vip_entitlement',
  hint: 'mrs_vip_ads_hint',
  expiredNotice: 'mrs_ads_expired_notice',
  expiredNoticePending: 'mrs_reward_expired_notice_pending',
  revoked: 'mrs_reward_revoked',
  justUnlocked: 'mrs_reward_just_unlocked',
  cooldownUntil: 'mrs_reward_cooldown_until',
  sponsorReward: 'mrs_sponsor_reward_state',
  dailyPass: 'mrs_daily_pass',
  adFree: 'shahintv_adfree_activation',
  expiryTipShown: 'mrs_1h_vip_expiry_tip_shown',
} as const;

export interface EntitlementValidationResult {
  valid: boolean;
  reason: string | null;
  isReward: boolean;
  isPaidVip: boolean;
  expiresAt: string | null;
}

export interface SponsorRewardValidationResult {
  valid: boolean;
  pending: boolean;
  reason: string | null;
  expiresAt: string | null;
}

export interface AdFreeValidationResult {
  valid: boolean;
  isRewardCode: boolean;
  reason: string | null;
  expiresAt: string | null;
}

export interface RewardAdValidationResult {
  valid: boolean;
  reason: string | null;
  normalizedUrl: string | null;
}

export interface CleanupRewardSessionResult {
  cleanedCount: number;
  clearedKeys: string[];
}

export interface CleanupRewardSessionOptions {
  nowMs?: number;
  keepJustUnlocked?: boolean;
  clearExpiredNotice?: boolean;
  clearAdExpiredNotice?: boolean;
  clearCooldown?: boolean;
  closeModal?: boolean;
}

export interface MrsEntitlementExternalApi {
  parseTimestampMs?: (tsOrIso: unknown) => number;
  isTimestampExpired?: (tsOrIso: unknown, nowMs?: number) => boolean;
  getRemainingTimestampSeconds?: (tsOrIso: unknown, nowMs?: number) => number;
  evaluateSessionExpiration?: (
    createdAt: unknown,
    opts?: SessionExpirationOptions
  ) => SessionExpirationEvaluation;
  validateSessionStatus?: (
    session: Record<string, unknown> | null | undefined,
    opts?: SessionExpirationOptions
  ) => SessionStatusValidationResult;
  evaluatePassExpiration?: (
    record: Record<string, unknown> | null | undefined,
    opts?: PassExpirationOptions
  ) => PassExpirationEvaluation;
  isDailyPassExpired?: (
    pass: Record<string, unknown> | null | undefined,
    nowMs?: number,
    opts?: { requireExpiry?: boolean }
  ) => boolean;
  isRewardEntitlement?: (ent: unknown) => boolean;
  isPaidVipEntitlement?: (ent: unknown, nowMs?: number) => boolean;
  isRewardAdFreeCode?: (code: unknown) => boolean;
  isRejectedLegacyRewardCode?: (code: unknown) => boolean;
  validateEntitlementRecord?: (ent: unknown, opts?: Record<string, unknown>) => EntitlementValidationResult;
  validateSponsorRewardRecord?: (sr: unknown, opts?: Record<string, unknown>) => SponsorRewardValidationResult;
  validateAdFreeActivationRecord?: (af: unknown, opts?: Record<string, unknown>) => AdFreeValidationResult;
  validateRewardAd?: (payload: unknown, opts?: Record<string, unknown>) => RewardAdValidationResult;
  getSavedEntitlement?: () => any;
  cleanup?: (opts?: CleanupRewardSessionOptions | Record<string, unknown>) => number;
  cleanupSession?: (opts?: CleanupRewardSessionOptions) => CleanupRewardSessionResult;
  clearStale?: (markExpiredNotice?: boolean, opts?: Record<string, unknown>) => void;
  override?: (overrides: Partial<MrsEntitlementExternalApi>) => MrsEntitlementExternalApi;
  resetOverrides?: () => MrsEntitlementExternalApi;
  defaults?: MrsEntitlementExternalApi;
}

export function getExternalEntitlementApi(): MrsEntitlementExternalApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as any).MRS_ENTITLEMENT;
  return api && typeof api === 'object' ? (api as MrsEntitlementExternalApi) : null;
}

function safeLsGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeLsRemove(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

export function parseTimestampMs(tsOrIso: unknown): number {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.parseTimestampMs === 'function') {
    return Number(shared.parseTimestampMs(tsOrIso));
  }
  return baseParseTimestampMs(tsOrIso);
}

export function getRemainingTimestampSeconds(tsOrIso: unknown, nowMs = Date.now()): number {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.getRemainingTimestampSeconds === 'function') {
    const val = Number(shared.getRemainingTimestampSeconds(tsOrIso, nowMs));
    return Number.isFinite(val) ? Math.max(0, val) : 0;
  }
  return baseGetRemainingTimestampSeconds(tsOrIso, nowMs);
}

export function evaluateSessionExpiration(
  createdAt: unknown,
  options: SessionExpirationOptions = {}
): SessionExpirationEvaluation {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.evaluateSessionExpiration === 'function') {
    return shared.evaluateSessionExpiration(createdAt, options);
  }
  return baseEvaluateSessionExpiration(createdAt, options);
}

export function isTimestampExpired(tsOrIso: unknown, nowMs = Date.now()): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isTimestampExpired === 'function') {
    return Boolean(shared.isTimestampExpired(tsOrIso, nowMs));
  }
  return baseIsTimestampExpired(tsOrIso, nowMs);
}

export function validateSessionStatus(
  session: Record<string, unknown> | null | undefined,
  options: SessionExpirationOptions = {}
): SessionStatusValidationResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.validateSessionStatus === 'function') {
    return shared.validateSessionStatus(session, options);
  }
  return baseValidateSessionStatus(session, options);
}

export function evaluatePassExpiration(
  record: Record<string, unknown> | null | undefined,
  options: PassExpirationOptions = {}
): PassExpirationEvaluation {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.evaluatePassExpiration === 'function') {
    return shared.evaluatePassExpiration(record, options);
  }
  return baseEvaluatePassExpiration(record, options);
}

export function isDailyPassExpired(
  pass: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
  options: { requireExpiry?: boolean } = {}
): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isDailyPassExpired === 'function') {
    return Boolean(shared.isDailyPassExpired(pass, nowMs, options));
  }
  return baseIsDailyPassExpired(pass, nowMs, options);
}

export function isRejectedLegacyRewardCode(code: unknown): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isRejectedLegacyRewardCode === 'function') {
    return Boolean(shared.isRejectedLegacyRewardCode(code));
  }
  return String(code || '').trim().toUpperCase() === 'SPONSOR_REWARD_VIP';
}

export function isReferralRewardCode(code: unknown): boolean {
  const upper = String(code || '').trim().toUpperCase();
  return (
    upper.startsWith('REFERRAL_') ||
    upper.startsWith('REF-WELCOME-') ||
    upper.startsWith('CAMELLIA-REWARD-')
  );
}

export function isRewardAdFreeCode(code: unknown): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isRewardAdFreeCode === 'function') {
    return Boolean(shared.isRewardAdFreeCode(code));
  }
  const upper = String(code || '').trim().toUpperCase();
  return (
    !upper ||
    upper === 'REWARD_1H_VIP' ||
    upper === 'SPONSOR_REWARD_1H' ||
    upper === 'SPONSOR_REWARD_ACTIVE' ||
    upper === 'SPONSOR_REWARD_VIP' ||
    upper.startsWith('MONETAG_REWARD_')
  );
}

export function isRewardEntitlementRecord(parsed: any): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isRewardEntitlement === 'function') {
    return Boolean(shared.isRewardEntitlement(parsed));
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const kind = String(parsed.kind || '').trim().toLowerCase();
  const plan = String(parsed.plan || '').trim().toLowerCase();
  return (
    kind === 'reward' ||
    kind === 'sponsor_reward' ||
    plan === 'reward1h' ||
    plan === 'sponsor_reward'
  );
}

export function isSponsorOrTempRewardRecord(parsed: any): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (isRewardEntitlementRecord(parsed)) return true;
  const code = String(parsed.code || '').trim().toUpperCase();
  return (
    code === 'REWARD_1H_VIP' ||
    code === 'SPONSOR_REWARD_1H' ||
    code === 'SPONSOR_REWARD_ACTIVE' ||
    code.startsWith('MONETAG_REWARD_') ||
    code.startsWith('CAMELLIA-REWARD-') ||
    code.startsWith('REFERRAL_') ||
    code.startsWith('REF-WELCOME-')
  );
}

export function validateEntitlementRecord(
  ent: any,
  options: { nowMs?: number; allowMissingToken?: boolean; deviceRevoked?: boolean } = {}
): EntitlementValidationResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.validateEntitlementRecord === 'function') {
    return shared.validateEntitlementRecord(ent, options);
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!ent || typeof ent !== 'object' || Array.isArray(ent)) {
    return { valid: false, reason: 'malformed', isReward: false, isPaidVip: false, expiresAt: null };
  }
  const isReward = isRewardEntitlementRecord(ent);
  if (isRejectedLegacyRewardCode(ent.code)) {
    return { valid: false, reason: 'legacy_rejected', isReward: true, isPaidVip: false, expiresAt: null };
  }
  const passEval = evaluatePassExpiration(ent, { nowMs, expiryFields: ['expiresAt'] });
  const expVal = (passEval.expiresAtRaw as string | null) || null;
  if (passEval.revoked) {
    return { valid: false, reason: 'revoked', isReward, isPaidVip: false, expiresAt: expVal };
  }
  if (passEval.status === 'expired') {
    return { valid: false, reason: 'expired', isReward, isPaidVip: false, expiresAt: expVal };
  }
  const isDeviceRevoked =
    typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : safeLsGet(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';
  if (isDeviceRevoked && isReward) {
    return { valid: false, reason: 'device_revoked', isReward: true, isPaidVip: false, expiresAt: expVal };
  }
  if (!options.allowMissingToken && (typeof ent.token !== 'string' || !ent.token.trim())) {
    return { valid: false, reason: 'missing_token', isReward, isPaidVip: false, expiresAt: expVal };
  }
  if (!passEval.valid) {
    return {
      valid: false,
      reason: passEval.expired ? 'expired' : passEval.reason || 'expired',
      isReward,
      isPaidVip: false,
      expiresAt: expVal,
    };
  }
  const entKind = String(ent.kind || '').trim().toLowerCase();
  const entTier = String(ent.tier || '').trim().toLowerCase();
  const entPlan = String(ent.plan || '').trim().toLowerCase();
  const isNonVipKind =
    Boolean(entKind && entKind !== 'vip') ||
    entTier === 'none' ||
    entTier === 'daily' ||
    entTier === 'free' ||
    entPlan === 'none' ||
    entPlan === 'daily' ||
    entPlan === 'free';
  const hasVipSignal =
    entKind === 'vip' ||
    Boolean(entPlan && !isNonVipKind) ||
    (typeof ent.token === 'string' && ent.token.trim().length > 0) ||
    ent.active === true;
  const isPaidVip = !isReward && !isNonVipKind && hasVipSignal;
  return {
    valid: isReward || isPaidVip,
    reason: isReward || isPaidVip ? null : 'unknown_plan',
    isReward,
    isPaidVip,
    expiresAt: expVal,
  };
}

export function validateSponsorRewardRecord(
  sr: any,
  options: { nowMs?: number; requireActiveFlag?: boolean } = {}
): SponsorRewardValidationResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.validateSponsorRewardRecord === 'function') {
    return shared.validateSponsorRewardRecord(sr, options);
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!sr || typeof sr !== 'object' || Array.isArray(sr)) {
    return { valid: false, pending: false, reason: 'malformed', expiresAt: null };
  }
  if (isRejectedLegacyRewardCode(sr.code)) {
    return { valid: false, pending: false, reason: 'legacy_rejected', expiresAt: null };
  }
  const passEval = evaluatePassExpiration(sr, { nowMs, expiryFields: ['expiresAt', 'expiryDate'] });
  const expRaw = (passEval.expiresAtRaw as string | null) || null;
  if (passEval.revoked) {
    return { valid: false, pending: false, reason: 'revoked', expiresAt: expRaw };
  }
  if (!passEval.valid) {
    return {
      valid: false,
      pending: false,
      reason: passEval.expired ? 'expired' : passEval.reason || 'expired',
      expiresAt: expRaw,
    };
  }
  if (passEval.status === 'pending' && typeof sr.token === 'string' && sr.token.trim()) {
    return { valid: true, pending: true, reason: null, expiresAt: expRaw };
  }
  const hasActiveFlag =
    sr.active === true ||
    passEval.status === 'active' ||
    passEval.status === 'verified' ||
    passEval.status === 'claimed';
  if (options.requireActiveFlag && (!hasActiveFlag || !expRaw)) {
    return { valid: false, pending: false, reason: 'inactive', expiresAt: expRaw };
  }
  return { valid: true, pending: false, reason: null, expiresAt: expRaw };
}

export function validateAdFreeActivationRecord(
  af: any,
  options: {
    nowMs?: number;
    deviceRevoked?: boolean;
    deviceId?: string | null;
    requireActiveState?: boolean;
  } = {}
): AdFreeValidationResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.validateAdFreeActivationRecord === 'function') {
    return shared.validateAdFreeActivationRecord(af, options);
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (!af || typeof af !== 'object' || Array.isArray(af)) {
    return { valid: false, isRewardCode: false, reason: 'malformed', expiresAt: null };
  }
  const afCode = String(af.code || '').trim().toUpperCase();
  const isRewardCode = isRewardAdFreeCode(afCode);
  if (isRejectedLegacyRewardCode(afCode)) {
    return { valid: false, isRewardCode: true, reason: 'legacy_rejected', expiresAt: null };
  }
  const passEval = evaluatePassExpiration(af, { nowMs, expiryFields: ['expiryDate', 'expiresAt'] });
  const expRaw = (passEval.expiresAtRaw as string | null) || null;
  if (passEval.revoked) {
    return { valid: false, isRewardCode, reason: 'revoked', expiresAt: expRaw };
  }
  if (passEval.status === 'expired') {
    return { valid: false, isRewardCode, reason: 'expired', expiresAt: expRaw };
  }
  const isDeviceRevoked =
    typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : safeLsGet(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';
  if (isDeviceRevoked && isRewardCode) {
    return { valid: false, isRewardCode, reason: 'device_revoked', expiresAt: expRaw };
  }
  if (options.deviceId && af.deviceId && String(af.deviceId) !== String(options.deviceId)) {
    return { valid: false, isRewardCode, reason: 'device_mismatch', expiresAt: expRaw };
  }
  if (!passEval.valid) {
    return {
      valid: false,
      isRewardCode,
      reason: passEval.expired ? 'expired' : passEval.reason || 'expired',
      expiresAt: expRaw,
    };
  }
  if (options.requireActiveState) {
    const hasActiveState =
      af.isActive === true ||
      af.isAdFree === true ||
      passEval.status === 'active' ||
      passEval.status === 'verified' ||
      passEval.status === 'claimed';
    if (!hasActiveState || !expRaw) {
      return { valid: false, isRewardCode, reason: 'inactive', expiresAt: expRaw };
    }
  }
  return { valid: true, isRewardCode, reason: null, expiresAt: expRaw };
}

export function validateRewardAd(
  payload: any,
  options: {
    skipNonce?: boolean;
    requireNetwork?: boolean;
    requireWatchMs?: boolean;
    requireUrl?: boolean;
    minAllowedWatchMs?: number;
  } = {}
): RewardAdValidationResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.validateRewardAd === 'function') {
    return shared.validateRewardAd(payload, options);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, reason: 'invalid_payload', normalizedUrl: null };
  }
  if (payload.network !== undefined && payload.network !== null && payload.network !== '') {
    if (String(payload.network).trim().toLowerCase() !== 'monetag') {
      return { valid: false, reason: 'unsupported_network', normalizedUrl: null };
    }
  } else if (options.requireNetwork !== false) {
    return { valid: false, reason: 'missing_network', normalizedUrl: null };
  }
  if (!options.skipNonce) {
    const nonce = typeof payload.nonce === 'string' ? payload.nonce.trim() : '';
    if (!/^[a-f0-9]{16,128}$/i.test(nonce)) {
      return { valid: false, reason: 'invalid_nonce', normalizedUrl: null };
    }
  }
  const minAllowed =
    typeof options.minAllowedWatchMs === 'number' && Number.isFinite(options.minAllowedWatchMs)
      ? Math.max(100, options.minAllowedWatchMs)
      : 100;
  if (payload.minWatchMs !== undefined && payload.minWatchMs !== null) {
    const watchMs = Number(payload.minWatchMs);
    if (!Number.isFinite(watchMs) || watchMs < minAllowed || watchMs > 600_000) {
      return { valid: false, reason: 'invalid_watch_duration', normalizedUrl: null };
    }
  } else if (options.requireWatchMs) {
    return { valid: false, reason: 'missing_watch_duration', normalizedUrl: null };
  }
  if (payload.zoneId !== undefined && payload.zoneId !== null && payload.zoneId !== '') {
    if (!sanitizeMonetagZoneIdStrict(payload.zoneId)) {
      return { valid: false, reason: 'invalid_zone_id', normalizedUrl: null };
    }
  }
  let normalizedUrl: string | null = null;
  if (payload.rewardUrl !== undefined && payload.rewardUrl !== null && payload.rewardUrl !== '') {
    if (!isSafeMonetagZoneUrl(payload.rewardUrl)) {
      return { valid: false, reason: 'unsafe_reward_url', normalizedUrl: null };
    }
    normalizedUrl = String(payload.rewardUrl).trim();
  } else if (options.requireUrl) {
    return { valid: false, reason: 'missing_reward_url', normalizedUrl: null };
  }
  return { valid: true, reason: null, normalizedUrl };
}

export function isPaidVipEntitlementRecord(parsed: any, nowMs = Date.now()): boolean {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.isPaidVipEntitlement === 'function') {
    return Boolean(shared.isPaidVipEntitlement(parsed, nowMs));
  }
  const check = validateEntitlementRecord(parsed, { nowMs, allowMissingToken: false });
  return Boolean(check.valid && check.isPaidVip);
}

export function clearVipCookieAndRuntimeFlag(): void {
  try {
    if (typeof document !== 'undefined') {
      document.cookie = 'mrs_vip_active=0; max-age=0; path=/; SameSite=Lax';
    }
    if (typeof window !== 'undefined') {
      (window as any).__MRS_IS_VIP = false;
    }
  } catch {
    // ignore storage/cookie errors
  }
}

export function setVipCookieAndRuntimeFlag(expiresAt?: string): void {
  try {
    if (typeof document !== 'undefined') {
      let maxAgeSec = 2592000;
      if (expiresAt) {
        const remSec = getRemainingTimestampSeconds(expiresAt);
        if (remSec > 0) {
          maxAgeSec = Math.max(3600, Math.min(remSec, 31536000));
        }
      }
      document.cookie = `mrs_vip_active=1; max-age=${maxAgeSec}; path=/; SameSite=Lax`;
    }
    if (typeof window !== 'undefined') {
      (window as any).__MRS_IS_VIP = true;
    }
  } catch {
    // ignore storage/cookie errors
  }
}

export function cleanupRewardSessionArtifacts(
  options: CleanupRewardSessionOptions = {}
): CleanupRewardSessionResult {
  const shared = getExternalEntitlementApi();
  if (shared && typeof shared.cleanupSession === 'function') {
    const res = shared.cleanupSession(options);
    if (res && typeof res.cleanedCount === 'number' && Array.isArray(res.clearedKeys)) {
      return res;
    }
  }
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const clearedKeys: string[] = [];
  const isRevoked = safeLsGet(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';

  if (!options.keepJustUnlocked && safeLsGet(ENTITLEMENT_STORAGE_KEYS.justUnlocked) !== null) {
    safeLsRemove(ENTITLEMENT_STORAGE_KEYS.justUnlocked);
    clearedKeys.push(ENTITLEMENT_STORAGE_KEYS.justUnlocked);
  }
  if ((options.clearExpiredNotice || isRevoked) && safeLsGet(ENTITLEMENT_STORAGE_KEYS.expiredNoticePending) !== null) {
    safeLsRemove(ENTITLEMENT_STORAGE_KEYS.expiredNoticePending);
    clearedKeys.push(ENTITLEMENT_STORAGE_KEYS.expiredNoticePending);
  }
  if (options.clearAdExpiredNotice && safeLsGet(ENTITLEMENT_STORAGE_KEYS.expiredNotice) !== null) {
    safeLsRemove(ENTITLEMENT_STORAGE_KEYS.expiredNotice);
    clearedKeys.push(ENTITLEMENT_STORAGE_KEYS.expiredNotice);
  }
  const rawCooldown = safeLsGet(ENTITLEMENT_STORAGE_KEYS.cooldownUntil);
  if (rawCooldown !== null) {
    const cdMs = parseTimestampMs(rawCooldown);
    if (options.clearCooldown || Number.isNaN(cdMs) || isTimestampExpired(cdMs, nowMs)) {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.cooldownUntil);
      clearedKeys.push(ENTITLEMENT_STORAGE_KEYS.cooldownUntil);
    }
  }
  if (options.closeModal !== false && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
    try {
      const modal = document.getElementById('mrs-reward-verify-modal');
      if (modal && modal.parentNode) {
        modal.parentNode.removeChild(modal);
      }
    } catch {
      // ignore DOM errors
    }
  }
  return {
    cleanedCount: clearedKeys.length,
    clearedKeys,
  };
}

export function consumeRewardJustUnlockedFlag(): boolean {
  if (safeLsGet(ENTITLEMENT_STORAGE_KEYS.justUnlocked) === '1') {
    safeLsRemove(ENTITLEMENT_STORAGE_KEYS.justUnlocked);
    return true;
  }
  return false;
}

export interface CleanupRewardArtifactsOptions extends CleanupRewardSessionOptions {
  markFirstTime1hExpiryTip?: boolean;
}

export interface CleanupRewardArtifactsResult {
  cleanedCount: number;
  expiredTemp1hVip: boolean;
  expiredAdFreePass: boolean;
  deviceRevoked: boolean;
}

function sweepExpiredAdFreeArtifact(nowMs: number, deviceRevoked: boolean): {
  cleaned: number;
  expiredTemp1hVip: boolean;
  expiredAdFreePass: boolean;
} {
  const rawAfBefore = safeLsGet(ENTITLEMENT_STORAGE_KEYS.adFree);
  if (!rawAfBefore) {
    return { cleaned: 0, expiredTemp1hVip: false, expiredAdFreePass: false };
  }
  try {
    const af = JSON.parse(rawAfBefore);
    const afCode = String(af?.code || '').trim().toUpperCase();
    const afCheck = validateAdFreeActivationRecord(af, { nowMs, deviceRevoked });
    const isTimeExpired = afCheck.reason === 'expired' && Boolean(af?.expiryDate || af?.expiresAt);
    const isTemp1h =
      afCheck.isRewardCode ||
      afCode.startsWith('CAMELLIA-REWARD-') ||
      Number(af?.durationMonths) === 0;

    if (
      !afCheck.valid &&
      (afCheck.isRewardCode ||
        afCheck.reason === 'legacy_rejected' ||
        afCheck.reason === 'malformed' ||
        afCheck.reason === 'expired' ||
        afCheck.reason === 'revoked')
    ) {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.adFree);
      return {
        cleaned: 1,
        expiredTemp1hVip: Boolean(isTimeExpired && isTemp1h),
        expiredAdFreePass: true,
      };
    }
    return { cleaned: 0, expiredTemp1hVip: false, expiredAdFreePass: false };
  } catch {
    safeLsRemove(ENTITLEMENT_STORAGE_KEYS.adFree);
    return { cleaned: 1, expiredTemp1hVip: false, expiredAdFreePass: true };
  }
}

function sweepStandaloneRewardStorage(
  nowMs: number,
  deviceRevoked: boolean,
  rawEntBefore: string | null,
  sessionOpts: CleanupRewardSessionOptions
): number {
  let cleanedCount = 0;
  let parsedEntBefore: any = null;
  if (rawEntBefore) {
    try {
      parsedEntBefore = JSON.parse(rawEntBefore);
    } catch {
      parsedEntBefore = null;
    }
  }

  if (deviceRevoked) {
    const hasValidPaidVip = Boolean(parsedEntBefore && isPaidVipEntitlementRecord(parsedEntBefore, nowMs));
    if (!hasValidPaidVip) {
      if (safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement) !== null) cleanedCount += 1;
      if (safeLsGet(ENTITLEMENT_STORAGE_KEYS.hint) !== null) cleanedCount += 1;
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
      clearVipCookieAndRuntimeFlag();
    }
    for (const k of [ENTITLEMENT_STORAGE_KEYS.sponsorReward, ENTITLEMENT_STORAGE_KEYS.dailyPass]) {
      if (safeLsGet(k) !== null) {
        safeLsRemove(k);
        cleanedCount += 1;
      }
    }
    const sessRes = cleanupRewardSessionArtifacts({
      ...sessionOpts,
      nowMs,
      clearExpiredNotice: true,
      closeModal: sessionOpts.closeModal !== undefined ? sessionOpts.closeModal : true,
    });
    return cleanedCount + sessRes.cleanedCount;
  }

  if (rawEntBefore) {
    if (!parsedEntBefore || typeof parsedEntBefore !== 'object') {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
      cleanedCount += 1;
    } else if (isRewardEntitlementRecord(parsedEntBefore)) {
      const entCheck = validateEntitlementRecord(parsedEntBefore, {
        nowMs,
        allowMissingToken: true,
        deviceRevoked: false,
      });
      if (!entCheck.valid) {
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.justUnlocked);
        clearVipCookieAndRuntimeFlag();
        cleanedCount += 1;
      }
    }
  }

  const rawHint = safeLsGet(ENTITLEMENT_STORAGE_KEYS.hint);
  if (rawHint && !safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement)) {
    try {
      const parsedHint = JSON.parse(rawHint);
      const hintEval = evaluatePassExpiration(parsedHint, {
        nowMs,
        expiryFields: ['expiresAt'],
        requireExpiry: true,
      });
      if (!hintEval.valid) {
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
        cleanedCount += 1;
      }
    } catch {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
      cleanedCount += 1;
    }
  }

  const rawSponsor = safeLsGet(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
  if (rawSponsor) {
    try {
      const sr = JSON.parse(rawSponsor);
      const srCheck = validateSponsorRewardRecord(sr, { nowMs });
      if (!srCheck.valid) {
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
        cleanedCount += 1;
      }
    } catch {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
      cleanedCount += 1;
    }
  }

  const rawDaily = safeLsGet(ENTITLEMENT_STORAGE_KEYS.dailyPass);
  if (rawDaily) {
    try {
      const daily = JSON.parse(rawDaily);
      if (!daily || isDailyPassExpired(daily, nowMs)) {
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.dailyPass);
        cleanedCount += 1;
      }
    } catch {
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.dailyPass);
      cleanedCount += 1;
    }
  }

  const sessRes = cleanupRewardSessionArtifacts({
    ...sessionOpts,
    nowMs,
    keepJustUnlocked:
      sessionOpts.keepJustUnlocked !== undefined
        ? sessionOpts.keepJustUnlocked
        : Boolean(safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement)),
    clearExpiredNotice:
      sessionOpts.clearExpiredNotice !== undefined
        ? sessionOpts.clearExpiredNotice
        : isPaidVipEntitlementRecord(parsedEntBefore, nowMs),
    closeModal: sessionOpts.closeModal !== undefined ? sessionOpts.closeModal : false,
  });
  return cleanedCount + sessRes.cleanedCount;
}

/**
 * Inspects and purges expired, malformed, or revoked reward credentials from localStorage
 * while preserving valid, unexpired paid VIP passes and referral passes.
 */
export function cleanupExpiredOrRevokedRewardArtifacts(
  options: CleanupRewardArtifactsOptions = {}
): CleanupRewardArtifactsResult {
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const deviceRevoked = safeLsGet(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';

  const adFreeSweep = sweepExpiredAdFreeArtifact(nowMs, deviceRevoked);
  let cleanedCount = adFreeSweep.cleaned;
  let expiredTemp1hVip = adFreeSweep.expiredTemp1hVip;
  const expiredAdFreePass = adFreeSweep.expiredAdFreePass;

  // Inspect mrs_vip_entitlement before delegating so we know if a 1h reward entitlement just expired
  const rawEntBefore = safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement);
  if (rawEntBefore) {
    try {
      const ent = JSON.parse(rawEntBefore);
      if (isRewardEntitlementRecord(ent) && ent?.expiresAt && isTimestampExpired(ent.expiresAt, nowMs)) {
        expiredTemp1hVip = true;
      }
    } catch {
      // handled in cleanup pass
    }
  }

  const sessionOpts: CleanupRewardSessionOptions = {
    nowMs,
    keepJustUnlocked: options.keepJustUnlocked,
    clearExpiredNotice: options.clearExpiredNotice,
    clearAdExpiredNotice: options.clearAdExpiredNotice,
    clearCooldown: options.clearCooldown,
    closeModal: options.closeModal,
  };

  // Delegate to ad-gate.js / external MRS_ENTITLEMENT cleaner if active in browser
  const sharedApi = getExternalEntitlementApi();
  if (sharedApi && typeof sharedApi.cleanup === 'function') {
    cleanedCount += Number(sharedApi.cleanup(sessionOpts) || 0);
  } else {
    cleanedCount += sweepStandaloneRewardStorage(nowMs, deviceRevoked, rawEntBefore, sessionOpts);
  }

  if (expiredAdFreePass && !safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement)) {
    clearVipCookieAndRuntimeFlag();
  }

  if (options.markFirstTime1hExpiryTip && expiredTemp1hVip && typeof window !== 'undefined') {
    try {
      if (!localStorage.getItem(ENTITLEMENT_STORAGE_KEYS.expiryTipShown)) {
        localStorage.setItem(ENTITLEMENT_STORAGE_KEYS.expiryTipShown, '1');
        window.dispatchEvent(new CustomEvent('mrs_1h_vip_expired_first_time'));
      }
    } catch {
      // ignore
    }
  }

  return {
    cleanedCount,
    expiredTemp1hVip,
    expiredAdFreePass,
    deviceRevoked,
  };
}

export const VIP_RENEWAL_REMINDER_DISMISSED_KEY = 'mrs_vip_renewal_reminder_dismissed';
export const VIP_RENEWAL_WINDOW_SECONDS = 48 * 3600;

export function resolveRenewalPlanMonths(durationMonths?: unknown, plan?: unknown): 1 | 2 | 6 | 12 {
  const num = Number(durationMonths);
  if (num === 1 || num === 2 || num === 6 || num === 12) return num;
  if (typeof plan === 'string') {
    const match = plan.trim().toLowerCase().match(/^(\d{1,2})m$/);
    if (match) {
      const parsed = Number(match[1]);
      if (parsed === 1 || parsed === 2 || parsed === 6 || parsed === 12) return parsed;
    }
  }
  return 1;
}

export function formatRemainingExpiryLabel(remainingSeconds: number): string {
  const secs = Math.max(0, Math.floor(remainingSeconds));
  if (secs <= 0) return 'soon';
  const hours = Math.floor(secs / 3600);
  const mins = Math.max(1, Math.floor((secs % 3600) / 60));
  if (hours >= 1) {
    return `${hours}h ${mins}m`;
  }
  return `${Math.max(1, Math.ceil(secs / 60))}m`;
}

export interface PaidVipRenewalReminderState {
  shouldShow: boolean;
  isWithinRenewalWindow: boolean;
  suggestedRenewalMonths: 6 | 12;
  remainingSeconds: number;
  remainingLabel: string;
  planMonths: 1 | 2 | 6 | 12;
  expiryDate: string | null;
}

export function getPaidVipRenewalReminderState(opts: {
  adFreeState?: { isActive?: boolean; code?: string; expiryDate?: string; durationMonths?: number } | null;
  cachedEntitlement?: { plan?: string; kind?: string; expiresAt?: string } | null;
  userTier?: string | null;
  dismissedExpiry?: string | null;
  nowMs?: number;
}): PaidVipRenewalReminderState {
  const { adFreeState, cachedEntitlement, userTier, dismissedExpiry, nowMs = Date.now() } = opts || {};
  const planMonths = resolveRenewalPlanMonths(adFreeState?.durationMonths, cachedEntitlement?.plan);
  const suggestedRenewalMonths: 6 | 12 = planMonths === 12 ? 12 : 6;
  const expiryDate =
    (typeof adFreeState?.expiryDate === 'string' && adFreeState.expiryDate.trim()) ||
    (typeof cachedEntitlement?.expiresAt === 'string' && cachedEntitlement.expiresAt.trim()) ||
    null;

  const empty: PaidVipRenewalReminderState = {
    shouldShow: false,
    isWithinRenewalWindow: false,
    suggestedRenewalMonths,
    remainingSeconds: 0,
    remainingLabel: '',
    planMonths,
    expiryDate,
  };

  if (!adFreeState?.isActive || !expiryDate) return empty;
  if (userTier && userTier !== 'vip') return empty;

  const isTempOrReward = isSponsorOrTempRewardRecord({
    code: adFreeState.code,
    plan: cachedEntitlement?.plan,
    kind: cachedEntitlement?.kind,
  });
  if (isTempOrReward) return empty;

  const remainingSeconds = getRemainingTimestampSeconds(expiryDate, nowMs);
  if (remainingSeconds <= 0 || remainingSeconds > VIP_RENEWAL_WINDOW_SECONDS) {
    return empty;
  }

  const remainingLabel = formatRemainingExpiryLabel(remainingSeconds);

  if (dismissedExpiry && dismissedExpiry === expiryDate) {
    return {
      ...empty,
      isWithinRenewalWindow: true,
      remainingSeconds,
      remainingLabel,
    };
  }

  return {
    shouldShow: true,
    isWithinRenewalWindow: true,
    suggestedRenewalMonths,
    remainingSeconds,
    remainingLabel,
    planMonths,
    expiryDate,
  };
}
