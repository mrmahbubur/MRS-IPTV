import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { db, get, all, run, nowIso, tx } from './mrs-iptv-backend/src/db.js';
import {
  blacklistDevice,
  cleanupExpiredRewardArtifacts,
  evaluateRewardDeviceEligibility,
  expireOpenSessionsForDevice,
  expireStaleDailySessionIfNeeded,
  expireStaleRewardSessionIfNeeded,
  getDeviceBlacklistEntry,
  getDeviceRevocationStatus,
  getDhakaDayWindow,
  getRemainingTimestampSeconds,
  hashDevice,
  isDailyPassExpired,
  isTimestampExpired,
  issueDailyPassToken,
  listBlacklistedDevices,
  maybeCleanupExpiredRewardArtifacts,
  parseTimestampMs,
  resolveRequestTier,
  sanitizeDeviceId,
  signToken,
  unblacklistDevice,
} from './mrs-iptv-backend/src/redeem.js';
import { config as backendConfig } from './mrs-iptv-backend/src/config.js';
import { requireAdmin } from '../src/middleware/auth.js';
import { getTrustedClientIp } from './clientIp.js';
import {
  MONETAG_DEFAULT_VERIFICATION_ID,
  MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
  MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
  MONETAG_DEFAULT_POPUNDER_ZONE_ID,
  MONETAG_CANONICAL_ZONES,
  MONETAG_CAP_BOUNDS,
  MonetagAdCapsPolicy,
  buildMonetagZoneUrl,
  toRuntimeCaps,
  sanitizeMonetagZoneIdStrict,
  sanitizeMonetagVerificationIdStrict,
  sanitizeMonetagRewardedUrlStrict,
  validateMonetagZoneId,
  validateMonetagVerificationId,
  validateMonetagRewardedUrl,
  MonetagConfigValidationError,
  isValidShowFnIdentifier,
  validateRewardedSnippetStrict,
  resolveMonetagCoreZoneIds,
  resolveMonetagZoneTargetUrl,
  sanitizeMonetagCoreSchema,
} from '../src/lib/monetagConfig.js';

export interface MonetagZoneEntry {
  zoneId: string;
  url: string;
  network: 'Monetag Direct';
  format: 'banner' | 'interstitial';
  label: string;
}

/**
 * Exact verified owner Monetag zones (sourced from centralized monetagConfig).
 */
export const MONETAG_ZONES: MonetagZoneEntry[] = MONETAG_CANONICAL_ZONES.map((z) => ({
  zoneId: z.zoneId,
  url: z.url,
  network: z.network,
  format: z.format,
  label: z.label,
}));

export type { MonetagAdCapsPolicy };

export interface DailyAdPolicy {
  requiredAdsPerDay: number;
  dayTimezone: 'Asia/Dhaka';
  dayStartHour: number;
  minWatchMs: number;
  preloadTimeoutMs: number;
  secondAdMinViewMinutes: number;
  adFailureMode: 'allowOnce' | 'requireVip';
  failAllowOnceDays: number;
  maxStartsPerDevicePerDay: number;
  maxStartsPerIpPerDay: number;
  peakMatchAutoOneAd: boolean;
  autoDropOffProtect: boolean;
}

export interface AdSettings {
  formats: {
    banner: boolean;
    sticky: boolean;
    popunder: boolean;
    interstitial: boolean;
    push: boolean;
  };
  testMode: boolean;
  daily: DailyAdPolicy;
  monetag: {
    verificationId: string;
    vignetteZoneId: string;
    interstitialZoneId: string;
    popunderZoneId: string;
    showRegularAds: boolean;
    caps: MonetagAdCapsPolicy;
    rewarded: {
      enabled: boolean;
      snippet: string | null;
      showFn: string | null;
      zoneId: string | null;
      url: string | null;
    };
  };
}

export class AdPolicyValidationError extends Error {
  status: number;
  code: string;
  field?: string;
  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function sanitizeShowFn(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new AdPolicyValidationError(
      400,
      'invalid_show_fn',
      'Rewarded callback name must be a string identifier (e.g. show_123456).'
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 64) {
    throw new AdPolicyValidationError(
      400,
      'invalid_show_fn',
      'Rewarded callback name must be 64 characters or fewer.'
    );
  }
  const parts = trimmed.split('.');
  if (parts.length < 1 || parts.length > 4) {
    throw new AdPolicyValidationError(
      400,
      'invalid_show_fn',
      'Rewarded callback name may contain at most 4 dot-separated segments.'
    );
  }
  if (!isValidShowFnIdentifier(trimmed)) {
    throw new AdPolicyValidationError(
      400,
      'invalid_show_fn',
      'Rewarded callback name must be a safe global function identifier (e.g. show_123456).'
    );
  }
  return trimmed;
}

function trySanitizeShowFnEnv(raw: unknown): string | null {
  try {
    return sanitizeShowFn(raw);
  } catch {
    return null;
  }
}

export function sanitizeRewardedSnippet(raw: unknown): string | null {
  try {
    return validateRewardedSnippetStrict(raw);
  } catch (err: any) {
    throw new AdPolicyValidationError(
      400,
      'invalid_snippet',
      err?.message || 'Rewarded snippet contains disallowed inline patterns.'
    );
  }
}

function trySanitizeSnippetEnv(raw: unknown): string | null {
  try {
    return sanitizeRewardedSnippet(raw);
  } catch {
    return null;
  }
}

function sanitizeZoneId(raw: unknown): string | null {
  return sanitizeMonetagZoneIdStrict(raw);
}

function resolveRewardedZoneAndUrl(settings: AdSettings): {
  safeShowFn: string | null;
  rewardedZoneId: string | null;
  resolvedZoneId: string;
  rewardedUrl: string | null;
  monetagRewardedEnabled: boolean;
  rewardAvailableForUsers: boolean;
} {
  const safeShowFn = trySanitizeShowFnEnv(settings.monetag.rewarded.showFn);
  const rewardedZoneId = sanitizeZoneId(settings.monetag.rewarded.zoneId);
  const safeRewardedUrl = sanitizeMonetagRewardedUrlStrict(settings.monetag.rewarded.url);
  const interstitialZoneId =
    sanitizeZoneId(settings.monetag.interstitialZoneId) || MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID;

  const monetagRewardedEnabled = Boolean(
    settings.monetag.rewarded.enabled &&
      (settings.monetag.rewarded.snippet ||
        safeShowFn ||
        rewardedZoneId ||
        safeRewardedUrl ||
        MONETAG_CANONICAL_ZONES.length > 0)
  );
  const rewardAvailableForUsers = monetagRewardedEnabled;
  const resolvedZoneId = rewardedZoneId || MONETAG_CANONICAL_ZONES[0]?.zoneId || interstitialZoneId;
  const rewardedUrl = rewardAvailableForUsers
    ? resolveMonetagZoneTargetUrl({
        zoneId: rewardedZoneId,
        explicitUrl: safeRewardedUrl,
        zones: MONETAG_CANONICAL_ZONES,
        fallbackZoneId: resolvedZoneId,
      })
    : null;

  return {
    safeShowFn,
    rewardedZoneId,
    resolvedZoneId,
    rewardedUrl,
    monetagRewardedEnabled,
    rewardAvailableForUsers,
  };
}

function validateVerificationIdInput(
  raw: unknown,
  fallback: string,
  field = 'monetag.verificationId'
): string {
  if (raw === undefined) return fallback;
  try {
    return validateMonetagVerificationId(raw, { field });
  } catch (err: any) {
    if (err instanceof MonetagConfigValidationError) {
      throw new AdPolicyValidationError(400, err.code, err.message, err.field);
    }
    throw new AdPolicyValidationError(
      400,
      'invalid_verification_id',
      err?.message || 'Invalid Monetag verification ID.',
      field
    );
  }
}

function validateZoneIdInput(
  raw: unknown,
  fallback: string | null,
  allowEmpty: boolean,
  field = 'zoneId'
): string | null {
  if (raw === undefined) return fallback;
  try {
    return validateMonetagZoneId(raw, { field, allowEmpty });
  } catch (err: any) {
    if (err instanceof MonetagConfigValidationError) {
      throw new AdPolicyValidationError(400, err.code, err.message, err.field);
    }
    throw new AdPolicyValidationError(
      400,
      'invalid_zone_id',
      err?.message || 'Invalid Monetag zone ID.',
      field
    );
  }
}

function validateRewardedUrlInput(
  raw: unknown,
  fallback: string | null,
  allowEmpty: boolean,
  field = 'monetag.rewarded.url'
): string | null {
  if (raw === undefined) return fallback;
  try {
    return validateMonetagRewardedUrl(raw, { field, allowEmpty });
  } catch (err: any) {
    if (err instanceof MonetagConfigValidationError) {
      throw new AdPolicyValidationError(400, err.code, err.message, err.field);
    }
    throw new AdPolicyValidationError(
      400,
      'invalid_rewarded_url',
      err?.message || 'Invalid Monetag rewarded URL.',
      field
    );
  }
}

type CapKey = keyof typeof MONETAG_CAP_BOUNDS;

function clampCapEnv(raw: unknown, key: CapKey): number {
  const bounds = MONETAG_CAP_BOUNDS[key];
  const n = Number(raw);
  if (!Number.isFinite(n)) return bounds.defaultVal;
  return Math.min(bounds.max, Math.max(bounds.min, Math.trunc(n)));
}

function validateCapInput(raw: unknown, key: CapKey): number {
  const bounds = MONETAG_CAP_BOUNDS[key];
  let n = NaN;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    n = Number(raw.trim());
  }
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < bounds.min || n > bounds.max) {
    throw new AdPolicyValidationError(
      400,
      'invalid_ad_cap',
      `${key} must be an integer between ${bounds.min} and ${bounds.max}.`
    );
  }
  return n === 0 ? 0 : n;
}

function validateIntRange(raw: unknown, min: number, max: number, fieldName: string): number {
  let n = NaN;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    n = Number(raw.trim());
  }
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new AdPolicyValidationError(
      400,
      'invalid_ad_config',
      `${fieldName} must be an integer between ${min} and ${max}.`,
      fieldName
    );
  }
  return n;
}

function getDefaultCapsFromEnv(): MonetagAdCapsPolicy {
  const r = backendConfig.rewards || ({} as any);
  return {
    popunderCooldownMinutes: clampCapEnv(r.monetagPopunderCooldownMinutes, 'popunderCooldownMinutes'),
    popunderMaxPerDay: clampCapEnv(r.monetagPopunderMaxPerDay, 'popunderMaxPerDay'),
    interstitialCooldownSeconds: clampCapEnv(r.monetagInterstitialCooldownSeconds, 'interstitialCooldownSeconds'),
    interstitialMaxPerDay: clampCapEnv(r.monetagInterstitialMaxPerDay, 'interstitialMaxPerDay'),
    pushDelaySeconds: clampCapEnv(r.monetagPushDelaySeconds, 'pushDelaySeconds'),
    pushMinVisits: clampCapEnv(r.monetagPushMinVisits, 'pushMinVisits'),
    pushDeclineDays: clampCapEnv(r.monetagPushDeclineDays, 'pushDeclineDays'),
    emptySlotCollapseMs: clampCapEnv(r.monetagEmptySlotCollapseMs, 'emptySlotCollapseMs'),
  };
}

function getDefaultDailyFromEnv(): DailyAdPolicy {
  const d = (backendConfig as any).daily || {};
  return {
    requiredAdsPerDay: Math.min(2, Math.max(1, Number(d.requiredAdsPerDay ?? 1) || 1)),
    dayTimezone: 'Asia/Dhaka',
    dayStartHour: Math.min(23, Math.max(0, Number(d.dayStartHour ?? 4))),
    minWatchMs: Math.min(120000, Math.max(1000, Number(d.minWatchMs ?? 10000))),
    preloadTimeoutMs: Math.min(15000, Math.max(1000, Number(d.preloadTimeoutMs ?? 4000))),
    secondAdMinViewMinutes: Math.min(720, Math.max(1, Number(d.secondAdMinViewMinutes ?? 30))),
    adFailureMode: d.adFailureMode === 'requireVip' ? 'requireVip' : 'allowOnce',
    failAllowOnceDays: Math.min(90, Math.max(1, Number(d.failAllowOnceDays ?? 7))),
    maxStartsPerDevicePerDay: Math.min(50, Math.max(1, Number(d.maxStartsPerDevicePerDay ?? 4))),
    maxStartsPerIpPerDay: Math.min(500, Math.max(1, Number(d.maxStartsPerIpPerDay ?? 30))),
    peakMatchAutoOneAd: Boolean(d.peakMatchAutoOneAd ?? false),
    autoDropOffProtect: d.autoDropOffProtect !== undefined ? Boolean(d.autoDropOffProtect) : true,
  };
}

const DEFAULT_AD_SETTINGS: AdSettings = {
  formats: {
    banner: typeof backendConfig.rewards?.monetagBannerEnabled === 'boolean' ? backendConfig.rewards.monetagBannerEnabled : true,
    sticky: typeof backendConfig.rewards?.monetagStickyEnabled === 'boolean' ? backendConfig.rewards.monetagStickyEnabled : true,
    popunder: Boolean(backendConfig.rewards?.monetagPopunderEnabled),
    interstitial: typeof backendConfig.rewards?.monetagInterstitialEnabled === 'boolean' ? backendConfig.rewards.monetagInterstitialEnabled : true,
    push: Boolean(backendConfig.rewards?.monetagPushEnabled),
  },
  testMode: false,
  daily: getDefaultDailyFromEnv(),
  monetag: {
    verificationId:
      sanitizeMonetagVerificationIdStrict(backendConfig.rewards?.monetagVerificationId) ||
      MONETAG_DEFAULT_VERIFICATION_ID,
    vignetteZoneId:
      sanitizeZoneId(backendConfig.rewards?.monetagVignetteZoneId) ||
      MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
    interstitialZoneId:
      sanitizeZoneId(backendConfig.rewards?.monetagInterstitialZoneId) ||
      MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
    popunderZoneId:
      sanitizeZoneId(backendConfig.rewards?.monetagPopunderZoneId) ||
      MONETAG_DEFAULT_POPUNDER_ZONE_ID,
    showRegularAds: typeof backendConfig.rewards?.monetagShowRegularAds === 'boolean' ? backendConfig.rewards.monetagShowRegularAds : true,
    caps: getDefaultCapsFromEnv(),
    rewarded: {
      enabled: Boolean(backendConfig.rewards?.monetagRewardedEnabled),
      snippet: trySanitizeSnippetEnv(backendConfig.rewards?.monetagRewardedSnippet),
      showFn: trySanitizeShowFnEnv(backendConfig.rewards?.monetagRewardedShowFn),
      zoneId: sanitizeZoneId(backendConfig.rewards?.monetagRewardedZoneId),
      url: sanitizeMonetagRewardedUrlStrict(backendConfig.rewards?.monetagRewardedUrl),
    },
  },
};

export function getAdSettings(): AdSettings {
  try {
    const row = get('SELECT value_json FROM ad_settings WHERE key = ?', 'config') as { value_json?: string } | undefined;
    if (row?.value_json) {
      const parsed = JSON.parse(row.value_json);
      const parsedCaps = parsed.monetag?.caps || {};
      const parsedDaily = parsed.daily || {};
      const sanitizedMonetag = sanitizeMonetagCoreSchema(parsed.monetag, DEFAULT_AD_SETTINGS.monetag);
      if (sanitizedMonetag.hadInvalidFields) {
        console.warn('[adsRouter] Stored ad_settings contained invalid Monetag ID(s) or URL(s); using sanitized defaults where invalid.');
      }
      return {
        formats: {
          banner: typeof parsed.formats?.banner === 'boolean' ? parsed.formats.banner : DEFAULT_AD_SETTINGS.formats.banner,
          sticky: typeof parsed.formats?.sticky === 'boolean' ? parsed.formats.sticky : DEFAULT_AD_SETTINGS.formats.sticky,
          popunder: typeof parsed.formats?.popunder === 'boolean' ? parsed.formats.popunder : DEFAULT_AD_SETTINGS.formats.popunder,
          interstitial: typeof parsed.formats?.interstitial === 'boolean' ? parsed.formats.interstitial : DEFAULT_AD_SETTINGS.formats.interstitial,
          push: typeof parsed.formats?.push === 'boolean' ? parsed.formats.push : DEFAULT_AD_SETTINGS.formats.push,
        },
        testMode: false,
        daily: {
          requiredAdsPerDay:
            parsedDaily.requiredAdsPerDay !== undefined
              ? Math.min(2, Math.max(1, Math.trunc(Number(parsedDaily.requiredAdsPerDay) || 1)))
              : DEFAULT_AD_SETTINGS.daily.requiredAdsPerDay,
          dayTimezone: 'Asia/Dhaka',
          dayStartHour:
            parsedDaily.dayStartHour !== undefined
              ? Math.min(23, Math.max(0, Math.trunc(Number(parsedDaily.dayStartHour))))
              : DEFAULT_AD_SETTINGS.daily.dayStartHour,
          minWatchMs:
            parsedDaily.minWatchMs !== undefined
              ? Math.min(120000, Math.max(1000, Math.trunc(Number(parsedDaily.minWatchMs))))
              : DEFAULT_AD_SETTINGS.daily.minWatchMs,
          preloadTimeoutMs:
            parsedDaily.preloadTimeoutMs !== undefined
              ? Math.min(15000, Math.max(1000, Math.trunc(Number(parsedDaily.preloadTimeoutMs))))
              : DEFAULT_AD_SETTINGS.daily.preloadTimeoutMs,
          secondAdMinViewMinutes:
            parsedDaily.secondAdMinViewMinutes !== undefined
              ? Math.min(720, Math.max(1, Math.trunc(Number(parsedDaily.secondAdMinViewMinutes))))
              : DEFAULT_AD_SETTINGS.daily.secondAdMinViewMinutes,
          adFailureMode: parsedDaily.adFailureMode === 'requireVip' ? 'requireVip' : 'allowOnce',
          failAllowOnceDays:
            parsedDaily.failAllowOnceDays !== undefined
              ? Math.min(90, Math.max(1, Math.trunc(Number(parsedDaily.failAllowOnceDays))))
              : DEFAULT_AD_SETTINGS.daily.failAllowOnceDays,
          maxStartsPerDevicePerDay:
            parsedDaily.maxStartsPerDevicePerDay !== undefined
              ? Math.min(50, Math.max(1, Math.trunc(Number(parsedDaily.maxStartsPerDevicePerDay))))
              : DEFAULT_AD_SETTINGS.daily.maxStartsPerDevicePerDay,
          maxStartsPerIpPerDay:
            parsedDaily.maxStartsPerIpPerDay !== undefined
              ? Math.min(500, Math.max(1, Math.trunc(Number(parsedDaily.maxStartsPerIpPerDay))))
              : DEFAULT_AD_SETTINGS.daily.maxStartsPerIpPerDay,
          peakMatchAutoOneAd:
            typeof parsedDaily.peakMatchAutoOneAd === 'boolean'
              ? parsedDaily.peakMatchAutoOneAd
              : DEFAULT_AD_SETTINGS.daily.peakMatchAutoOneAd,
          autoDropOffProtect:
            typeof parsedDaily.autoDropOffProtect === 'boolean'
              ? parsedDaily.autoDropOffProtect
              : DEFAULT_AD_SETTINGS.daily.autoDropOffProtect,
        },
        monetag: {
          verificationId: sanitizedMonetag.verificationId,
          vignetteZoneId: sanitizedMonetag.vignetteZoneId,
          interstitialZoneId: sanitizedMonetag.interstitialZoneId,
          popunderZoneId: sanitizedMonetag.popunderZoneId,
          showRegularAds: typeof parsed.monetag?.showRegularAds === 'boolean' ? parsed.monetag.showRegularAds : DEFAULT_AD_SETTINGS.monetag.showRegularAds,
          caps: {
            popunderCooldownMinutes:
              parsedCaps.popunderCooldownMinutes !== undefined
                ? clampCapEnv(parsedCaps.popunderCooldownMinutes, 'popunderCooldownMinutes')
                : DEFAULT_AD_SETTINGS.monetag.caps.popunderCooldownMinutes,
            popunderMaxPerDay:
              parsedCaps.popunderMaxPerDay !== undefined
                ? clampCapEnv(parsedCaps.popunderMaxPerDay, 'popunderMaxPerDay')
                : DEFAULT_AD_SETTINGS.monetag.caps.popunderMaxPerDay,
            interstitialCooldownSeconds:
              parsedCaps.interstitialCooldownSeconds !== undefined
                ? clampCapEnv(parsedCaps.interstitialCooldownSeconds, 'interstitialCooldownSeconds')
                : DEFAULT_AD_SETTINGS.monetag.caps.interstitialCooldownSeconds,
            interstitialMaxPerDay:
              parsedCaps.interstitialMaxPerDay !== undefined
                ? clampCapEnv(parsedCaps.interstitialMaxPerDay, 'interstitialMaxPerDay')
                : DEFAULT_AD_SETTINGS.monetag.caps.interstitialMaxPerDay,
            pushDelaySeconds:
              parsedCaps.pushDelaySeconds !== undefined
                ? clampCapEnv(parsedCaps.pushDelaySeconds, 'pushDelaySeconds')
                : DEFAULT_AD_SETTINGS.monetag.caps.pushDelaySeconds,
            pushMinVisits:
              parsedCaps.pushMinVisits !== undefined
                ? clampCapEnv(parsedCaps.pushMinVisits, 'pushMinVisits')
                : DEFAULT_AD_SETTINGS.monetag.caps.pushMinVisits,
            pushDeclineDays:
              parsedCaps.pushDeclineDays !== undefined
                ? clampCapEnv(parsedCaps.pushDeclineDays, 'pushDeclineDays')
                : DEFAULT_AD_SETTINGS.monetag.caps.pushDeclineDays,
            emptySlotCollapseMs:
              parsedCaps.emptySlotCollapseMs !== undefined
                ? clampCapEnv(parsedCaps.emptySlotCollapseMs, 'emptySlotCollapseMs')
                : DEFAULT_AD_SETTINGS.monetag.caps.emptySlotCollapseMs,
          },
          rewarded: {
            enabled: Boolean(parsed.monetag?.rewarded?.enabled),
            snippet: trySanitizeSnippetEnv(parsed.monetag?.rewarded?.snippet),
            showFn: trySanitizeShowFnEnv(parsed.monetag?.rewarded?.showFn),
            zoneId:
              parsed.monetag?.rewarded && 'zoneId' in parsed.monetag.rewarded
                ? sanitizedMonetag.rewardedZoneId
                : DEFAULT_AD_SETTINGS.monetag.rewarded.zoneId,
            url:
              parsed.monetag?.rewarded && 'url' in parsed.monetag.rewarded
                ? sanitizedMonetag.rewardedUrl
                : DEFAULT_AD_SETTINGS.monetag.rewarded.url,
          },
        },
      };
    }
  } catch (err: any) {
    console.warn('[adsRouter] Failed to read stored ad_settings; falling back to defaults:', err?.message || err);
  }
  return JSON.parse(JSON.stringify(DEFAULT_AD_SETTINGS));
}

function validateBooleanField(raw: unknown, fallback: boolean, fieldName: string): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', `${fieldName} must be a boolean.`);
  }
  return raw;
}

const ALLOWED_ROOT_CONFIG_KEYS = new Set([
  'formats',
  'testMode',
  'daily',
  'requiredAdsPerDay',
  'REQUIRED_ADS_PER_DAY',
  'adFailureMode',
  'monetag',
]);
const ALLOWED_FORMATS_KEYS = new Set(['banner', 'sticky', 'popunder', 'interstitial', 'push']);
const ALLOWED_DAILY_KEYS = new Set([
  'requiredAdsPerDay',
  'dayStartHour',
  'minWatchMs',
  'preloadTimeoutMs',
  'secondAdMinViewMinutes',
  'adFailureMode',
  'failAllowOnceDays',
  'maxStartsPerDevicePerDay',
  'maxStartsPerIpPerDay',
  'peakMatchAutoOneAd',
  'autoDropOffProtect',
]);
const ALLOWED_MONETAG_KEYS = new Set([
  'verificationId',
  'vignetteZoneId',
  'interstitialZoneId',
  'interstitial',
  'popunderZoneId',
  'showRegularAds',
  'caps',
  'rewarded',
]);
const ALLOWED_INTERSTITIAL_KEYS = new Set(['zoneId']);
const ALLOWED_CAPS_KEYS = new Set(Object.keys(MONETAG_CAP_BOUNDS));
const ALLOWED_REWARDED_KEYS = new Set(['enabled', 'snippet', 'showFn', 'zoneId', 'url']);
const ALLOWED_REWARD_TOGGLE_KEYS = new Set([
  'network',
  'enabled',
  'showRegularAds',
  'showFn',
  'zoneId',
  'url',
  'rewardedUrl',
]);

function assertPlainObjectIfDefined(raw: unknown, fieldName: string): Record<string, any> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', `${fieldName} must be a JSON object.`);
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', `${fieldName} must be a plain JSON object.`);
  }
  return raw as Record<string, any>;
}

function assertNonEmptyPlainObjectIfDefined(raw: unknown, fieldName: string): Record<string, any> | undefined {
  const obj = assertPlainObjectIfDefined(raw, fieldName);
  if (obj && Object.getOwnPropertyNames(obj).length === 0) {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', `${fieldName} must not be an empty JSON object.`);
  }
  return obj;
}

function parseReportDaysParam(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 30;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new AdPolicyValidationError(400, 'invalid_query', 'days query parameter must be an integer between 1 and 90.');
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 90) {
    throw new AdPolicyValidationError(400, 'invalid_query', 'days query parameter must be between 1 and 90.');
  }
  return n;
}

function assertAllowedKeys(obj: Record<string, any>, allowed: Set<string>, fieldName: string): void {
  const names = Object.getOwnPropertyNames(obj);
  for (const key of names) {
    if (!allowed.has(key)) {
      throw new AdPolicyValidationError(
        400,
        'invalid_ad_config',
        `Unsupported field "${key}" in ${fieldName}.`
      );
    }
  }
}

export function saveAdSettings(partial: {
  formats?: Partial<AdSettings['formats']>;
  testMode?: boolean;
  requiredAdsPerDay?: number;
  REQUIRED_ADS_PER_DAY?: number;
  adFailureMode?: 'allowOnce' | 'requireVip';
  daily?: Partial<DailyAdPolicy>;
  monetag?: {
    verificationId?: string;
    vignetteZoneId?: string;
    interstitialZoneId?: string;
    interstitial?: { zoneId?: string };
    popunderZoneId?: string;
    showRegularAds?: boolean;
    caps?: Partial<MonetagAdCapsPolicy>;
    rewarded?: Partial<AdSettings['monetag']['rewarded']>;
  };
}): AdSettings {
  const rootObj = assertPlainObjectIfDefined(partial, 'payload');
  if (!rootObj || Object.getOwnPropertyNames(rootObj).length === 0) {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', 'Ad settings payload must be a non-empty JSON object.');
  }
  assertAllowedKeys(rootObj, ALLOWED_ROOT_CONFIG_KEYS, 'ad settings');

  const current = getAdSettings();
  const inFormats = assertNonEmptyPlainObjectIfDefined(rootObj.formats, 'formats');
  if (inFormats) assertAllowedKeys(inFormats, ALLOWED_FORMATS_KEYS, 'formats');

  const inDaily = assertNonEmptyPlainObjectIfDefined(rootObj.daily, 'daily');
  if (inDaily) assertAllowedKeys(inDaily, ALLOWED_DAILY_KEYS, 'daily');

  const inMonetag = assertNonEmptyPlainObjectIfDefined(rootObj.monetag, 'monetag');
  if (inMonetag) assertAllowedKeys(inMonetag, ALLOWED_MONETAG_KEYS, 'monetag');

  const inInterstitial = inMonetag
    ? assertNonEmptyPlainObjectIfDefined(inMonetag.interstitial, 'monetag.interstitial')
    : undefined;
  if (inInterstitial) assertAllowedKeys(inInterstitial, ALLOWED_INTERSTITIAL_KEYS, 'monetag.interstitial');

  const inCaps = inMonetag ? assertNonEmptyPlainObjectIfDefined(inMonetag.caps, 'monetag.caps') : undefined;
  if (inCaps) assertAllowedKeys(inCaps, ALLOWED_CAPS_KEYS, 'monetag.caps');

  const inRewarded = inMonetag
    ? assertNonEmptyPlainObjectIfDefined(inMonetag.rewarded, 'monetag.rewarded')
    : undefined;
  if (inRewarded) assertAllowedKeys(inRewarded, ALLOWED_REWARDED_KEYS, 'monetag.rewarded');

  const rawReqAds =
    inDaily?.requiredAdsPerDay !== undefined
      ? inDaily.requiredAdsPerDay
      : rootObj.requiredAdsPerDay !== undefined
        ? rootObj.requiredAdsPerDay
        : rootObj.REQUIRED_ADS_PER_DAY;
  const nextRequiredAdsPerDay =
    rawReqAds !== undefined
      ? validateIntRange(rawReqAds, 1, 2, 'daily.requiredAdsPerDay')
      : current.daily.requiredAdsPerDay;

  const rawFailMode =
    inDaily?.adFailureMode !== undefined ? inDaily.adFailureMode : rootObj.adFailureMode;
  let nextAdFailureMode = current.daily.adFailureMode;
  if (rawFailMode !== undefined) {
    if (rawFailMode !== 'allowOnce' && rawFailMode !== 'requireVip') {
      throw new AdPolicyValidationError(
        400,
        'invalid_ad_config',
        'daily.adFailureMode must be "allowOnce" or "requireVip".',
        'daily.adFailureMode'
      );
    }
    nextAdFailureMode = rawFailMode;
  }

  const hasFlatInterstitial = Boolean(
    inMonetag && 'interstitialZoneId' in inMonetag && inMonetag.interstitialZoneId !== undefined
  );
  const hasNestedInterstitial = Boolean(
    inInterstitial && 'zoneId' in inInterstitial && inInterstitial.zoneId !== undefined
  );
  const validatedFlatInterstitial = hasFlatInterstitial
    ? (validateZoneIdInput(
        inMonetag!.interstitialZoneId,
        current.monetag.interstitialZoneId,
        false,
        'monetag.interstitialZoneId'
      ) as string)
    : undefined;
  const validatedNestedInterstitial = hasNestedInterstitial
    ? (validateZoneIdInput(
        inInterstitial!.zoneId,
        current.monetag.interstitialZoneId,
        false,
        'monetag.interstitial.zoneId'
      ) as string)
    : undefined;

  if (
    validatedFlatInterstitial !== undefined &&
    validatedNestedInterstitial !== undefined &&
    validatedFlatInterstitial !== validatedNestedInterstitial
  ) {
    throw new AdPolicyValidationError(
      400,
      'invalid_zone_id',
      'monetag.interstitialZoneId and monetag.interstitial.zoneId must match when both are specified.',
      'monetag.interstitialZoneId'
    );
  }

  const nextInterstitialZoneId =
    validatedFlatInterstitial ?? validatedNestedInterstitial ?? current.monetag.interstitialZoneId;

  const next: AdSettings = {
    formats: {
      banner: validateBooleanField(inFormats?.banner, current.formats.banner, 'formats.banner'),
      sticky: validateBooleanField(inFormats?.sticky, current.formats.sticky, 'formats.sticky'),
      popunder: validateBooleanField(inFormats?.popunder, current.formats.popunder, 'formats.popunder'),
      interstitial: validateBooleanField(inFormats?.interstitial, current.formats.interstitial, 'formats.interstitial'),
      push: validateBooleanField(inFormats?.push, current.formats.push, 'formats.push'),
    },
    testMode: (() => {
      const requestedTestMode = validateBooleanField(partial.testMode, false, 'testMode');
      if (requestedTestMode) {
        throw new AdPolicyValidationError(
          400,
          'invalid_ad_config',
          'Test mode is permanently disabled; live run mode is always active.',
          'testMode'
        );
      }
      return false;
    })(),
    daily: {
      requiredAdsPerDay: nextRequiredAdsPerDay,
      dayTimezone: 'Asia/Dhaka',
      dayStartHour:
        inDaily && 'dayStartHour' in inDaily && inDaily.dayStartHour !== undefined
          ? validateIntRange(inDaily.dayStartHour, 0, 23, 'daily.dayStartHour')
          : current.daily.dayStartHour,
      minWatchMs:
        inDaily && 'minWatchMs' in inDaily && inDaily.minWatchMs !== undefined
          ? validateIntRange(inDaily.minWatchMs, 1000, 120000, 'daily.minWatchMs')
          : current.daily.minWatchMs,
      preloadTimeoutMs:
        inDaily && 'preloadTimeoutMs' in inDaily && inDaily.preloadTimeoutMs !== undefined
          ? validateIntRange(inDaily.preloadTimeoutMs, 1000, 15000, 'daily.preloadTimeoutMs')
          : current.daily.preloadTimeoutMs,
      secondAdMinViewMinutes:
        inDaily && 'secondAdMinViewMinutes' in inDaily && inDaily.secondAdMinViewMinutes !== undefined
          ? validateIntRange(inDaily.secondAdMinViewMinutes, 1, 720, 'daily.secondAdMinViewMinutes')
          : current.daily.secondAdMinViewMinutes,
      adFailureMode: nextAdFailureMode,
      failAllowOnceDays:
        inDaily && 'failAllowOnceDays' in inDaily && inDaily.failAllowOnceDays !== undefined
          ? validateIntRange(inDaily.failAllowOnceDays, 1, 90, 'daily.failAllowOnceDays')
          : current.daily.failAllowOnceDays,
      maxStartsPerDevicePerDay:
        inDaily && 'maxStartsPerDevicePerDay' in inDaily && inDaily.maxStartsPerDevicePerDay !== undefined
          ? validateIntRange(inDaily.maxStartsPerDevicePerDay, 1, 50, 'daily.maxStartsPerDevicePerDay')
          : current.daily.maxStartsPerDevicePerDay,
      maxStartsPerIpPerDay:
        inDaily && 'maxStartsPerIpPerDay' in inDaily && inDaily.maxStartsPerIpPerDay !== undefined
          ? validateIntRange(inDaily.maxStartsPerIpPerDay, 1, 500, 'daily.maxStartsPerIpPerDay')
          : current.daily.maxStartsPerIpPerDay,
      peakMatchAutoOneAd: validateBooleanField(
        inDaily?.peakMatchAutoOneAd,
        current.daily.peakMatchAutoOneAd,
        'daily.peakMatchAutoOneAd'
      ),
      autoDropOffProtect: validateBooleanField(
        inDaily?.autoDropOffProtect,
        current.daily.autoDropOffProtect,
        'daily.autoDropOffProtect'
      ),
    },
    monetag: {
      verificationId:
        inMonetag && 'verificationId' in inMonetag && inMonetag.verificationId !== undefined
          ? validateVerificationIdInput(
              inMonetag.verificationId,
              current.monetag.verificationId,
              'monetag.verificationId'
            )
          : current.monetag.verificationId,
      vignetteZoneId:
        inMonetag && 'vignetteZoneId' in inMonetag && inMonetag.vignetteZoneId !== undefined
          ? (validateZoneIdInput(
              inMonetag.vignetteZoneId,
              current.monetag.vignetteZoneId,
              false,
              'monetag.vignetteZoneId'
            ) as string)
          : current.monetag.vignetteZoneId,
      interstitialZoneId: nextInterstitialZoneId,
      popunderZoneId:
        inMonetag && 'popunderZoneId' in inMonetag && inMonetag.popunderZoneId !== undefined
          ? (validateZoneIdInput(
              inMonetag.popunderZoneId,
              current.monetag.popunderZoneId,
              false,
              'monetag.popunderZoneId'
            ) as string)
          : current.monetag.popunderZoneId,
      showRegularAds: validateBooleanField(inMonetag?.showRegularAds, current.monetag.showRegularAds, 'monetag.showRegularAds'),
      caps: {
        popunderCooldownMinutes:
          inCaps && 'popunderCooldownMinutes' in inCaps && inCaps.popunderCooldownMinutes !== undefined
            ? validateCapInput(inCaps.popunderCooldownMinutes, 'popunderCooldownMinutes')
            : current.monetag.caps.popunderCooldownMinutes,
        popunderMaxPerDay:
          inCaps && 'popunderMaxPerDay' in inCaps && inCaps.popunderMaxPerDay !== undefined
            ? validateCapInput(inCaps.popunderMaxPerDay, 'popunderMaxPerDay')
            : current.monetag.caps.popunderMaxPerDay,
        interstitialCooldownSeconds:
          inCaps && 'interstitialCooldownSeconds' in inCaps && inCaps.interstitialCooldownSeconds !== undefined
            ? validateCapInput(inCaps.interstitialCooldownSeconds, 'interstitialCooldownSeconds')
            : current.monetag.caps.interstitialCooldownSeconds,
        interstitialMaxPerDay:
          inCaps && 'interstitialMaxPerDay' in inCaps && inCaps.interstitialMaxPerDay !== undefined
            ? validateCapInput(inCaps.interstitialMaxPerDay, 'interstitialMaxPerDay')
            : current.monetag.caps.interstitialMaxPerDay,
        pushDelaySeconds:
          inCaps && 'pushDelaySeconds' in inCaps && inCaps.pushDelaySeconds !== undefined
            ? validateCapInput(inCaps.pushDelaySeconds, 'pushDelaySeconds')
            : current.monetag.caps.pushDelaySeconds,
        pushMinVisits:
          inCaps && 'pushMinVisits' in inCaps && inCaps.pushMinVisits !== undefined
            ? validateCapInput(inCaps.pushMinVisits, 'pushMinVisits')
            : current.monetag.caps.pushMinVisits,
        pushDeclineDays:
          inCaps && 'pushDeclineDays' in inCaps && inCaps.pushDeclineDays !== undefined
            ? validateCapInput(inCaps.pushDeclineDays, 'pushDeclineDays')
            : current.monetag.caps.pushDeclineDays,
        emptySlotCollapseMs:
          inCaps && 'emptySlotCollapseMs' in inCaps && inCaps.emptySlotCollapseMs !== undefined
            ? validateCapInput(inCaps.emptySlotCollapseMs, 'emptySlotCollapseMs')
            : current.monetag.caps.emptySlotCollapseMs,
      },
      rewarded: {
        enabled: validateBooleanField(inRewarded?.enabled, current.monetag.rewarded.enabled, 'monetag.rewarded.enabled'),
        snippet:
          inRewarded && Object.prototype.hasOwnProperty.call(inRewarded, 'snippet') && inRewarded.snippet !== undefined
            ? sanitizeRewardedSnippet(inRewarded.snippet)
            : current.monetag.rewarded.snippet,
        showFn:
          inRewarded && Object.prototype.hasOwnProperty.call(inRewarded, 'showFn') && inRewarded.showFn !== undefined
            ? sanitizeShowFn(inRewarded.showFn)
            : current.monetag.rewarded.showFn,
        zoneId:
          inRewarded && Object.prototype.hasOwnProperty.call(inRewarded, 'zoneId') && inRewarded.zoneId !== undefined
            ? validateZoneIdInput(inRewarded.zoneId, null, true, 'monetag.rewarded.zoneId')
            : current.monetag.rewarded.zoneId,
        url:
          inRewarded && Object.prototype.hasOwnProperty.call(inRewarded, 'url') && inRewarded.url !== undefined
            ? validateRewardedUrlInput(inRewarded.url, null, true, 'monetag.rewarded.url')
            : current.monetag.rewarded.url,
      },
    },
  };

  run(
    `INSERT INTO ad_settings(key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    'config',
    JSON.stringify(next),
    nowIso()
  );
  return next;
}

function hashClientIp(ip: string): string {
  const secret = backendConfig.tokenSecret || backendConfig.securitySecret || 'mrs-iptv-ad-ip-hmac';
  return crypto.createHmac('sha256', secret).update(String(ip || 'unknown')).digest('hex').slice(0, 32);
}

function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractTokensAndDevice(req: Request): {
  vipToken: string;
  dailyToken: string;
  deviceId: string;
} {
  const readHeader = (name: string): string => {
    if (typeof (req as any)?.get === 'function') return String((req as any).get(name) || '');
    const h = (req as any)?.headers?.[name.toLowerCase()];
    return Array.isArray(h) ? String(h[0] || '') : String(h || '');
  };
  const auth = readHeader('authorization');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const headerVip = readHeader('x-vip-token').trim();
  const queryTok = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  const vipToken = bearer || headerVip || queryTok;

  const headerDaily = readHeader('x-daily-token').trim();
  const queryDaily = typeof req.query?.dailyToken === 'string' ? req.query.dailyToken.trim() : '';
  const dailyToken = headerDaily || queryDaily;

  const rawDeviceId =
    readHeader('x-device-id') ||
    (typeof req.query?.deviceId === 'string' ? req.query.deviceId : '') ||
    (req.body && typeof req.body.deviceId === 'string' ? req.body.deviceId : '');
  const deviceId = String(rawDeviceId || '').trim();

  return { vipToken, dailyToken, deviceId };
}

export function resolveRequestTierFromRequest(req: Request) {
  const { vipToken, dailyToken, deviceId } = extractTokensAndDevice(req);
  return resolveRequestTier({ vipToken, dailyToken, deviceId });
}

export function isVipRequest(req: Request): boolean {
  try {
    const resolved = resolveRequestTierFromRequest(req);
    return resolved.tier === 'vip' || resolved.tier === 'reward';
  } catch {
    return false;
  }
}

function computeNextGateAt(params: {
  tier: string;
  adsDone: number;
  adsRequired: number;
  stage1At: number | null;
  secondAdMinViewMinutes: number;
  nowMs: number;
}): string | null {
  const { tier, adsDone, adsRequired, stage1At, secondAdMinViewMinutes, nowMs } = params;
  if (tier === 'vip' || tier === 'reward') return null;
  if (adsDone >= adsRequired) return null;
  if (adsDone >= 1 && adsRequired >= 2 && stage1At) {
    return new Date(stage1At + secondAdMinViewMinutes * 60_000).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function getDhakaLocalHour(nowMs = Date.now()): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Dhaka',
      hour: 'numeric',
      hour12: false,
    }).format(new Date(nowMs));
    const parsed = Number.parseInt(formatted, 10);
    if (Number.isFinite(parsed)) {
      return parsed === 24 ? 0 : Math.min(23, Math.max(0, parsed));
    }
  } catch {
    // Fallback UTC+6
  }
  const dhakaDate = new Date(nowMs + 6 * 3600_000);
  return dhakaDate.getUTCHours();
}

export function isDhakaPeakMatchWindow(nowMs = Date.now()): boolean {
  const hour = getDhakaLocalHour(nowMs);
  // Prime live cricket/football broadcast hours in Asia/Dhaka: 18:00 - 00:59
  return hour >= 18 || hour === 0;
}

export function getRecentGateDropOffMetrics(hours = 48, nowMs = Date.now()): {
  gateShown: number;
  adStarted: number;
  adCompleted: number;
  closedEarly: number;
  leftAtGate: number;
  dropOffPercent: number;
} {
  try {
    const sinceIso = new Date(nowMs - Math.max(1, hours) * 3600_000).toISOString();
    const rows = all(
      `SELECT event, COUNT(*) AS cnt
       FROM ad_funnel_events
       WHERE created_at >= ?
         AND event IN ('gate_shown', 'ad_started', 'ad_completed', 'closed_early', 'left_at_gate')
       GROUP BY event`,
      sinceIso
    ) as Array<{ event: string; cnt: number }>;
    const map = Object.fromEntries(rows.map((r) => [r.event, Number(r.cnt || 0)]));
    const gateShown = map.gate_shown || 0;
    const adStarted = map.ad_started || 0;
    const adCompleted = map.ad_completed || 0;
    const closedEarly = map.closed_early || 0;
    const leftAtGate = map.left_at_gate || 0;
    const dropOffNumerator = leftAtGate + closedEarly;
    const dropOffPercent =
      gateShown > 0
        ? Number(Math.min(100, (dropOffNumerator / gateShown) * 100).toFixed(1))
        : adStarted > 0
          ? Number(Math.min(100, (Math.max(0, adStarted - adCompleted) / adStarted) * 100).toFixed(1))
          : 0;
    return {
      gateShown,
      adStarted,
      adCompleted,
      closedEarly,
      leftAtGate,
      dropOffPercent,
    };
  } catch {
    return {
      gateShown: 0,
      adStarted: 0,
      adCompleted: 0,
      closedEarly: 0,
      leftAtGate: 0,
      dropOffPercent: 0,
    };
  }
}

export interface EffectiveDailyPolicyResolution {
  baseRequiredAdsPerDay: number;
  effectiveRequiredAdsPerDay: number;
  peakMatchWindowActive: boolean;
  dropOffAutoGuardActive: boolean;
  autoSnappedToOneAd: boolean;
  recentGateShown: number;
  recentDropOffPercent: number;
  optimizerReason: string | null;
}

export function resolveEffectiveDailyPolicy(
  settings: AdSettings,
  opts?: {
    nowMs?: number;
    metricsOverride?: { gateShown: number; dropOffPercent: number };
  }
): EffectiveDailyPolicyResolution {
  const nowMs = opts?.nowMs ?? Date.now();
  const baseRequiredAdsPerDay = Math.min(2, Math.max(1, Number(settings.daily?.requiredAdsPerDay || 1)));
  const peakMatchWindowActive = isDhakaPeakMatchWindow(nowMs);
  const metrics = opts?.metricsOverride ?? getRecentGateDropOffMetrics(48, nowMs);
  const dropOffAutoGuardActive = Boolean(
    settings.daily?.autoDropOffProtect !== false &&
      metrics.gateShown >= 20 &&
      metrics.dropOffPercent > 25
  );

  let effectiveRequiredAdsPerDay = baseRequiredAdsPerDay;
  let optimizerReason: string | null = null;

  if (baseRequiredAdsPerDay > 1) {
    if (dropOffAutoGuardActive && settings.daily?.peakMatchAutoOneAd && peakMatchWindowActive) {
      effectiveRequiredAdsPerDay = 1;
      optimizerReason = `Peak match hours + ${metrics.dropOffPercent}% gate drop-off guard active (auto-capped to 1 short ad).`;
    } else if (dropOffAutoGuardActive) {
      effectiveRequiredAdsPerDay = 1;
      optimizerReason = `Auto-guard reduced daily requirement to 1 short ad (48h drop-off ${metrics.dropOffPercent}% > 25%).`;
    } else if (settings.daily?.peakMatchAutoOneAd && peakMatchWindowActive) {
      effectiveRequiredAdsPerDay = 1;
      optimizerReason = 'Peak match hours optimizer active (18:00–00:59 BD): 1 short preloaded ad enabled.';
    }
  } else if (settings.daily?.peakMatchAutoOneAd && peakMatchWindowActive) {
    optimizerReason = 'Peak match hours active (18:00–00:59 BD) with optimal 1 short ad.';
  } else if (dropOffAutoGuardActive) {
    optimizerReason = `Drop-off guard active (${metrics.dropOffPercent}% > 25%); keeping 1 short ad.`;
  }

  return {
    baseRequiredAdsPerDay,
    effectiveRequiredAdsPerDay,
    peakMatchWindowActive,
    dropOffAutoGuardActive,
    autoSnappedToOneAd: Boolean(baseRequiredAdsPerDay > 1 && effectiveRequiredAdsPerDay === 1 && dropOffAutoGuardActive),
    recentGateShown: metrics.gateShown,
    recentDropOffPercent: metrics.dropOffPercent,
    optimizerReason,
  };
}

export interface PeakRewardPairingSummary {
  peakMatchWindowActive: boolean;
  rewardedReady: boolean;
  status: 'active_paired' | 'peak_missing_rewarded' | 'standby_paired' | 'standby_unpaired';
  rewardedConversionsDuringPeak: number;
  totalRewardedConversions: number;
  peakRewardSharePercent: number;
  peakRewardStarts: number;
  totalRewardedStarts: number;
  peakClaimRatePercent: number;
  totalClaimRatePercent: number;
  pairingRecommendation: string | null;
}

export function getPeakRewardPairingSummary(
  settings: AdSettings,
  sinceIso: string,
  nowMs = Date.now()
): PeakRewardPairingSummary {
  const peakMatchWindowActive = isDhakaPeakMatchWindow(nowMs);
  const { rewardAvailableForUsers } = resolveRewardedZoneAndUrl(settings);
  let rewardedConversionsDuringPeak = 0;
  let totalRewardedConversions = 0;
  let peakRewardStarts = 0;
  let totalRewardedStarts = 0;

  try {
    const grantRows = all(
      `SELECT granted_at FROM reward_grants WHERE granted_at >= ?`,
      sinceIso
    ) as Array<{ granted_at?: string }>;
    for (const row of grantRows) {
      if (!row?.granted_at) continue;
      totalRewardedConversions += 1;
      const ms = Date.parse(row.granted_at);
      if (Number.isFinite(ms) && isDhakaPeakMatchWindow(ms)) {
        rewardedConversionsDuringPeak += 1;
      }
    }

    const startRows = all(
      `SELECT created_at FROM reward_sessions WHERE created_at >= ?`,
      sinceIso
    ) as Array<{ created_at?: string }>;
    for (const row of startRows) {
      if (!row?.created_at) continue;
      totalRewardedStarts += 1;
      const ms = Date.parse(row.created_at);
      if (Number.isFinite(ms) && isDhakaPeakMatchWindow(ms)) {
        peakRewardStarts += 1;
      }
    }
  } catch {
    rewardedConversionsDuringPeak = 0;
    totalRewardedConversions = 0;
    peakRewardStarts = 0;
    totalRewardedStarts = 0;
  }

  const peakRewardSharePercent =
    totalRewardedConversions > 0
      ? Number(((rewardedConversionsDuringPeak / totalRewardedConversions) * 100).toFixed(1))
      : 0;
  const peakClaimRatePercent =
    peakRewardStarts > 0
      ? Number(Math.min(100, (rewardedConversionsDuringPeak / peakRewardStarts) * 100).toFixed(1))
      : 0;
  const totalClaimRatePercent =
    totalRewardedStarts > 0
      ? Number(Math.min(100, (totalRewardedConversions / totalRewardedStarts) * 100).toFixed(1))
      : 0;

  const status: PeakRewardPairingSummary['status'] = peakMatchWindowActive
    ? rewardAvailableForUsers
      ? 'active_paired'
      : 'peak_missing_rewarded'
    : rewardAvailableForUsers
      ? 'standby_paired'
      : 'standby_unpaired';

  const pairingRecommendation = !rewardAvailableForUsers
    ? peakMatchWindowActive
      ? 'Peak Dhaka match hours are active right now—enable a verified Monetag rewarded zone to capture high-intent 1h VIP trials.'
      : 'Enable a verified Monetag rewarded zone before 18:00 BD kickoff hours to maximize 1h VIP trial pairing.'
    : peakMatchWindowActive
      ? `Peak 1h VIP pairing is active (${rewardedConversionsDuringPeak}/${peakRewardStarts} peak starts claimed · ${peakClaimRatePercent}% claim rate).`
      : `Rewarded 1h VIP slot armed for evening kickoff (${peakRewardSharePercent}% of ${totalRewardedConversions} grants happen during 18:00–00:59 BD; ${totalClaimRatePercent}% overall claim rate).`;

  return {
    peakMatchWindowActive,
    rewardedReady: Boolean(rewardAvailableForUsers),
    status,
    rewardedConversionsDuringPeak,
    totalRewardedConversions,
    peakRewardSharePercent,
    peakRewardStarts,
    totalRewardedStarts,
    peakClaimRatePercent,
    totalClaimRatePercent,
    pairingRecommendation,
  };
}

export function getDailyStatusSnapshot(params: {
  deviceId: string | null;
  resolvedTier: 'vip' | 'reward' | 'daily' | 'none';
  resolvedExpiresAt: string | null;
  settings?: AdSettings;
}) {
  const settings = params.settings || getAdSettings();
  const nowMs = Date.now();
  const win = getDhakaDayWindow(settings.daily.dayStartHour, nowMs);
  const effectivePolicy = resolveEffectiveDailyPolicy(settings, { nowMs });
  const adsRequired = effectivePolicy.effectiveRequiredAdsPerDay;
  let adsDone = 0;
  let stage1At: number | null = null;
  let passExpiresAt: string | null = params.resolvedExpiresAt;
  let failAllowUsedRecently = false;
  let isBlacklisted = false;

  if (params.deviceId) {
    const devHash = hashDevice(params.deviceId);
    isBlacklisted = getDeviceRevocationStatus(devHash).revoked;
    const passRow = get(
      `SELECT ads_done, stage1_at, pass_expires_at, fail_grants_used
       FROM daily_passes WHERE device_hash = ? AND day = ?`,
      devHash,
      win.day
    ) as { ads_done?: number; stage1_at?: number | null; pass_expires_at?: number | null; fail_grants_used?: number } | undefined;
    if (passRow) {
      adsDone = Number(passRow.ads_done || 0);
      stage1At = passRow.stage1_at ? Number(passRow.stage1_at) : null;
      if (
        !isBlacklisted &&
        !passExpiresAt &&
        passRow.pass_expires_at &&
        !isDailyPassExpired({ pass_expires_at: Number(passRow.pass_expires_at) }, nowMs, { requireExpiry: true })
      ) {
        passExpiresAt = new Date(Number(passRow.pass_expires_at)).toISOString();
      }
    }
    const failCutoffMs = nowMs - settings.daily.failAllowOnceDays * 86_400_000;
    const recentFail = get(
      `SELECT last_fail_grant_at FROM daily_passes
       WHERE device_hash = ? AND last_fail_grant_at IS NOT NULL AND last_fail_grant_at >= ?
       ORDER BY last_fail_grant_at DESC LIMIT 1`,
      devHash,
      failCutoffMs
    ) as { last_fail_grant_at?: number } | undefined;
    failAllowUsedRecently = Boolean(recentFail?.last_fail_grant_at);
  }

  if (params.resolvedTier === 'vip' || params.resolvedTier === 'reward') {
    adsDone = Math.max(adsDone, adsRequired);
  }

  const nextGateAt = computeNextGateAt({
    tier: params.resolvedTier,
    adsDone,
    adsRequired,
    stage1At,
    secondAdMinViewMinutes: settings.daily.secondAdMinViewMinutes,
    nowMs,
  });

  return {
    adsDone,
    adsRequired,
    baseAdsRequired: effectivePolicy.baseRequiredAdsPerDay,
    peakMatchWindowActive: effectivePolicy.peakMatchWindowActive,
    dropOffAutoGuardActive: effectivePolicy.dropOffAutoGuardActive,
    autoSnappedToOneAd: effectivePolicy.autoSnappedToOneAd,
    optimizerReason: effectivePolicy.optimizerReason,
    tier: params.resolvedTier,
    expiresAt: passExpiresAt,
    nextGateAt,
    day: win.day,
    dayEndAt: win.dayEndIso,
    dayStartHour: settings.daily.dayStartHour,
    adFailureMode: settings.daily.adFailureMode,
    failAllowAvailable: !isBlacklisted && settings.daily.adFailureMode === 'allowOnce' && !failAllowUsedRecently,
    blacklisted: isBlacklisted,
  };
}

export function createAdsRouter() {
  const router = express.Router();

  try {
    cleanupExpiredRewardArtifacts();
  } catch {
    // Non-fatal during initial schema bootstrap
  }
  const rewardCleanupTimer = setInterval(() => {
    try {
      cleanupExpiredRewardArtifacts();
    } catch {
      // Keep periodic background cleanup resilient
    }
  }, 15 * 60_000);
  if (typeof rewardCleanupTimer.unref === 'function') {
    rewardCleanupTimer.unref();
  }

  // Simple in-memory rate limiter for /api/ads/event and /api/ads/funnel (max 60 requests per minute per IP)
  const eventBuckets = new Map<string, { count: number; resetAt: number }>();
  const rateLimitEvents = (req: Request, res: Response, next: express.NextFunction) => {
    const ip = getTrustedClientIp(req);
    const now = Date.now();
    const bucket = eventBuckets.get(ip);
    if (!bucket || isTimestampExpired(bucket.resetAt, now)) {
      eventBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    if (bucket.count >= 60) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: { code: 'rate_limited', message: 'Too many ad telemetry batches' },
      });
    }
    bucket.count += 1;
    return next();
  };

  // Dedicated rate limiter for daily gate endpoints (max 40 requests per minute per IP)
  const dailyBuckets = new Map<string, { count: number; resetAt: number }>();
  const rateLimitDaily = (req: Request, res: Response, next: express.NextFunction) => {
    const ip = getTrustedClientIp(req);
    const now = Date.now();
    const bucket = dailyBuckets.get(ip);
    if (!bucket || isTimestampExpired(bucket.resetAt, now)) {
      dailyBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    if (bucket.count >= 40) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: { code: 'rate_limited', message: 'Too many daily gate requests. Please wait a moment.' },
      });
    }
    bucket.count += 1;
    return next();
  };

  // 1. Public Monetag Ad Gate Runtime Config: GET /api/ads/config
  router.get('/api/ads/config', (_req: Request, res: Response) => {
    const settings = getAdSettings();
    const rewardsCfg = backendConfig.rewards || {
      durationMinutes: 60,
      minWatchMs: 15000,
      cooldownMinutes: 180,
      maxPerDevicePerDay: 3,
      maxPerIpPerDay: 6,
      maxStartsPerIpPerHour: 20,
      unlocksVipChannels: true,
      countsTowardDailyPass: true,
    };
    const {
      safeShowFn,
      rewardedZoneId,
      rewardedUrl,
      monetagRewardedEnabled,
      rewardAvailableForUsers,
    } = resolveRewardedZoneAndUrl(settings);
    const {
      verificationId,
      vignetteZoneId,
      vignetteUrl,
      interstitialZoneId,
      interstitialUrl,
      popunderZoneId,
      popunderUrl,
    } = resolveMonetagCoreZoneIds(settings.monetag, null, MONETAG_CANONICAL_ZONES);

    const effectivePolicy = resolveEffectiveDailyPolicy(settings);

    res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=45');
    return res.json({
      ok: true,
      data: {
        formats: settings.formats,
        testMode: settings.testMode,
        daily: {
          ...settings.daily,
          effectiveRequiredAdsPerDay: effectivePolicy.effectiveRequiredAdsPerDay,
          peakMatchWindowActive: effectivePolicy.peakMatchWindowActive,
          dropOffAutoGuardActive: effectivePolicy.dropOffAutoGuardActive,
          autoSnappedToOneAd: effectivePolicy.autoSnappedToOneAd,
          optimizerReason: effectivePolicy.optimizerReason,
        },
        monetag: {
          verificationId,
          vignetteZoneId,
          interstitialZoneId,
          popunderZoneId,
          vignette: {
            zoneId: vignetteZoneId,
            url: vignetteUrl,
          },
          interstitial: {
            zoneId: interstitialZoneId,
            url: interstitialUrl,
          },
          popunder: {
            zoneId: popunderZoneId,
            url: popunderUrl,
          },
          zones: MONETAG_CANONICAL_ZONES.map((z) => ({
            id: z.id,
            zoneId: z.zoneId,
            url: z.url,
            format: z.format,
            label: z.label,
          })),
          showRegularAds: Boolean(settings.monetag.showRegularAds),
          rewardedEnabled: monetagRewardedEnabled,
          rewardedShowFn: monetagRewardedEnabled ? safeShowFn : null,
          rewardedZoneId: rewardAvailableForUsers ? rewardedZoneId : null,
          rewardedUrl,
          caps: toRuntimeCaps(settings.monetag.caps),
          capPolicy: settings.monetag.caps,
        },
        rewards: {
          durationMinutes: rewardsCfg.durationMinutes,
          minWatchMs: rewardsCfg.minWatchMs,
          cooldownMinutes: rewardsCfg.cooldownMinutes,
          maxPerDevicePerDay: rewardsCfg.maxPerDevicePerDay,
          unlocksVipChannels: Boolean(rewardsCfg.unlocksVipChannels),
          countsTowardDailyPass: Boolean((rewardsCfg as any).countsTowardDailyPass ?? true),
          requirePostback: Boolean((rewardsCfg as any).requirePostback),
          anyRewardedAvailable: rewardAvailableForUsers,
        },
      },
      error: null,
    });
  });

  // 2. Daily Free TV Gate Endpoints (/api/daily/*)
  router.get('/api/daily/status', rateLimitDaily, (req: Request, res: Response) => {
    try {
      maybeCleanupExpiredRewardArtifacts();
    } catch {
      // Non-fatal opportunistic cleanup
    }
    const { deviceId } = extractTokensAndDevice(req);
    const cleanDevice = sanitizeDeviceId(deviceId);
    const resolved = resolveRequestTierFromRequest(req);
    const snap = getDailyStatusSnapshot({
      deviceId: cleanDevice,
      resolvedTier: resolved.tier,
      resolvedExpiresAt: resolved.expiresAt,
    });
    return res.json({
      ok: true,
      ...snap,
      data: snap,
      error: null,
    });
  });

  router.post('/api/daily/start', rateLimitDaily, (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Request body must be a JSON object.' },
      });
    }
    const deviceId = sanitizeDeviceId(req.body.deviceId || req.get('x-device-id'));
    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }

    const trigger = typeof req.body.trigger === 'string'
      ? req.body.trigger.trim().toLowerCase().slice(0, 32)
      : 'first_play';
    if (!['first_play', 'app_open', 'channel_switch', 'viewing_timer'].includes(trigger)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_trigger', message: 'Invalid gate trigger.' },
      });
    }

    const resolved = resolveRequestTierFromRequest(req);
    if (resolved.tier === 'vip' || resolved.tier === 'reward') {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'already_vip', message: 'Your VIP access is already active.' },
      });
    }

    const settings = getAdSettings();
    const nowMs = Date.now();
    try {
      maybeCleanupExpiredRewardArtifacts({ nowMs });
    } catch {
      // Non-fatal opportunistic cleanup
    }
    const win = getDhakaDayWindow(settings.daily.dayStartHour, nowMs);
    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const effectivePolicy = resolveEffectiveDailyPolicy(settings, { nowMs });
    const adsRequired = effectivePolicy.effectiveRequiredAdsPerDay;

    if (getDeviceRevocationStatus(devHash).revoked) {
      expireOpenSessionsForDevice(devHash);
      return res.status(403).json({
        ok: false,
        data: null,
        error: { code: 'device_revoked', message: 'Free ad-gate access for this device has been revoked due to policy limits.' },
      });
    }

    const passRow = get(
      `SELECT ads_done, stage1_at, pass_expires_at FROM daily_passes WHERE device_hash = ? AND day = ?`,
      devHash,
      win.day
    ) as { ads_done?: number; stage1_at?: number | null; pass_expires_at?: number | null } | undefined;

    const adsDone = Number(passRow?.ads_done || 0);
    if (adsDone >= adsRequired) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'already_unlocked', message: "Today's free TV pass is already active." },
      });
    }

    // If REQUIRED_ADS_PER_DAY=2 and 1 ad was already done today, require a different natural moment
    // (fresh app_open OR >= secondAdMinViewMinutes elapsed since ad 1) — never back-to-back.
    if (adsDone === 1 && adsRequired === 2 && trigger !== 'app_open') {
      const stage1At = parseTimestampMs(passRow?.stage1_at);
      const minGapMs = settings.daily.secondAdMinViewMinutes * 60_000;
      if (Number.isFinite(stage1At) && stage1At > 0 && !isTimestampExpired(stage1At + minGapMs, nowMs)) {
        const nextGateAt = new Date(stage1At + minGapMs).toISOString();
        return res.status(429).json({
          ok: false,
          data: null,
          error: {
            code: 'second_ad_cooldown',
            message: 'Your first ad already unlocked free TV. The optional second ad waits until your next visit or 30+ minutes of viewing.',
            nextGateAt,
          },
        });
      }
    }

    const devStartsRow = get(
      `SELECT COUNT(*) AS cnt FROM daily_ad_sessions WHERE device_hash = ? AND day = ?`,
      devHash,
      win.day
    ) as { cnt: number };
    if (Number(devStartsRow?.cnt || 0) >= settings.daily.maxStartsPerDevicePerDay) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'device_daily_start_cap',
          message: 'Daily ad check limit reached for this device. Try again later or go VIP.',
        },
      });
    }

    const ipStartsRow = get(
      `SELECT COUNT(*) AS cnt FROM daily_ad_sessions WHERE ip_hash = ? AND day = ?`,
      ipHash,
      win.day
    ) as { cnt: number };
    if (Number(ipStartsRow?.cnt || 0) >= settings.daily.maxStartsPerIpPerDay) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'ip_daily_start_cap',
          message: 'Daily limit reached for this network. Please try again later.',
        },
      });
    }

    const nonce = crypto.randomBytes(24).toString('hex');
    const minWatchMs = settings.daily.minWatchMs;

    tx(() => {
      run(
        `INSERT INTO daily_ad_sessions(nonce, device_hash, ip_hash, day, trigger_type, created_at, min_watch_ms, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'started')`,
        nonce,
        devHash,
        ipHash,
        win.day,
        trigger,
        nowMs,
        minWatchMs
      );
      run(
        `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)
         ON CONFLICT(device_hash, day) DO UPDATE SET
           ip_hash = excluded.ip_hash,
           started_at = COALESCE(daily_passes.started_at, excluded.started_at),
           updated_at = excluded.updated_at`,
        devHash,
        ipHash,
        win.day,
        nowMs,
        nowMs
      );
    });

    const payload = {
      nonce,
      minWatchMs,
      adNumber: adsDone + 1,
      adsRequired,
      baseAdsRequired: effectivePolicy.baseRequiredAdsPerDay,
      peakMatchWindowActive: effectivePolicy.peakMatchWindowActive,
      dropOffAutoGuardActive: effectivePolicy.dropOffAutoGuardActive,
      optimizerReason: effectivePolicy.optimizerReason,
      day: win.day,
      dayEndAt: win.dayEndIso,
      testMode: settings.testMode,
      preloadTimeoutMs: settings.daily.preloadTimeoutMs,
      expiresInSec: 600,
    };

    return res.json({
      ok: true,
      nonce,
      minWatchMs,
      data: payload,
      error: null,
    });
  });

  router.post('/api/daily/complete', rateLimitDaily, (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Request body must be a JSON object.' },
      });
    }
    const nonce = typeof req.body.nonce === 'string' ? req.body.nonce.trim() : '';
    const deviceId = sanitizeDeviceId(req.body.deviceId || req.get('x-device-id'));

    if (!/^[a-f0-9]{16,128}$/i.test(nonce)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_nonce', message: 'Invalid daily session nonce.' },
      });
    }
    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }

    const settings = getAdSettings();
    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const effectivePolicy = resolveEffectiveDailyPolicy(settings);
    const adsRequired = effectivePolicy.effectiveRequiredAdsPerDay;

    try {
      const outcome = tx(() => {
        if (getDeviceRevocationStatus(devHash).revoked) {
          expireOpenSessionsForDevice(devHash);
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              403,
              'device_revoked',
              'Free ad-gate access for this device has been revoked due to policy limits.'
            ),
          };
        }
        const session = get('SELECT * FROM daily_ad_sessions WHERE nonce = ?', nonce) as any;
        if (!session) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(404, 'session_not_found', 'Daily ad session not found.'),
          };
        }
        if (session.device_hash !== devHash) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(403, 'device_mismatch', 'Device mismatch for daily ad session.'),
          };
        }
        const nowMs = Date.now();
        const staleCheck = expireStaleDailySessionIfNeeded(session, { nowMs });
        if (staleCheck.alreadyUsed) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(409, 'nonce_already_used', 'This daily ad session has already been completed.'),
          };
        }
        if (staleCheck.expired) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              410,
              'session_expired',
              staleCheck.isExpiredStatus
                ? 'Daily ad session has expired.'
                : 'Daily ad session expired (older than 10 minutes).'
            ),
          };
        }
        const createdMs = staleCheck.createdMs;
        const requiredWatchMs = Number(session.min_watch_ms || settings.daily.minWatchMs);
        if (!Number.isFinite(createdMs) || !isTimestampExpired(createdMs + requiredWatchMs, nowMs)) {
          const remainingSec = Math.max(1, getRemainingTimestampSeconds(createdMs + requiredWatchMs, nowMs));
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              400,
              'too_early',
              `Please finish watching the short ad (${remainingSec}s remaining).`
            ),
          };
        }

        run(
          "UPDATE daily_ad_sessions SET status='completed', completed_at=? WHERE id=?",
          nowMs,
          session.id
        );

        const win = getDhakaDayWindow(settings.daily.dayStartHour, nowMs);
        const existingPass = get(
          `SELECT ads_done, stage1_at, pass_expires_at FROM daily_passes WHERE device_hash = ? AND day = ?`,
          devHash,
          session.day
        ) as { ads_done?: number; stage1_at?: number | null; pass_expires_at?: number | null } | undefined;

        const prevDone = Number(existingPass?.ads_done || 0);
        const newAdsDone = Math.min(adsRequired, prevDone + 1);
        const stage1At = existingPass?.stage1_at ? Number(existingPass.stage1_at) : nowMs;
        const passExpiresMs = win.dayEndMs;
        const passExpiresIso = new Date(passExpiresMs).toISOString();

        run(
          `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, stage1_at, pass_expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(device_hash, day) DO UPDATE SET
             ip_hash = excluded.ip_hash,
             ads_done = MAX(daily_passes.ads_done, excluded.ads_done),
             stage1_at = COALESCE(daily_passes.stage1_at, excluded.stage1_at),
             pass_expires_at = excluded.pass_expires_at,
             updated_at = excluded.updated_at`,
          devHash,
          ipHash,
          session.day,
          newAdsDone,
          createdMs,
          stage1At,
          passExpiresMs,
          nowMs
        );

        const passToken = (issueDailyPassToken as unknown as (opts: Record<string, unknown>) => string)({
          deviceHash: devHash,
          day: session.day,
          adsDone: newAdsDone,
          adsRequired,
          expiresAtMs: passExpiresMs,
        });

        const nextGateAt = computeNextGateAt({
          tier: 'daily',
          adsDone: newAdsDone,
          adsRequired,
          stage1At,
          secondAdMinViewMinutes: settings.daily.secondAdMinViewMinutes,
          nowMs,
        });

        return {
          ok: true as const,
          data: {
            passToken,
            token: passToken,
            tier: 'daily' as const,
            expiresAt: passExpiresIso,
            adsDone: newAdsDone,
            adsRequired,
            baseAdsRequired: effectivePolicy.baseRequiredAdsPerDay,
            peakMatchWindowActive: effectivePolicy.peakMatchWindowActive,
            dropOffAutoGuardActive: effectivePolicy.dropOffAutoGuardActive,
            optimizerReason: effectivePolicy.optimizerReason,
            day: session.day,
            dayEndAt: passExpiresIso,
            nextGateAt,
            fullyUnlocked: newAdsDone >= adsRequired,
          },
        };
      });

      if (!outcome.ok) {
        throw outcome.error;
      }
      const result = outcome.data;

      return res.json({
        ok: true,
        passToken: result.passToken,
        expiresAt: result.expiresAt,
        adsDone: result.adsDone,
        adsRequired: result.adsRequired,
        tier: result.tier,
        day: result.day,
        dayEndAt: result.dayEndAt,
        nextGateAt: result.nextGateAt,
        data: result,
        error: null,
      });
    } catch (err: any) {
      if (err instanceof AdPolicyValidationError) {
        return res.status(err.status).json({
          ok: false,
          data: null,
          error: { code: err.code, message: err.message },
        });
      }
      return res.status(500).json({
        ok: false,
        data: null,
        error: { code: 'daily_complete_failed', message: err?.message || 'Failed to complete daily ad.' },
      });
    }
  });

  // Friendly ad-blocker / preload-timeout allowance (once per device per 7 days when adFailureMode === 'allowOnce')
  router.post('/api/daily/fail-allow', rateLimitDaily, (req: Request, res: Response) => {
    const deviceId = sanitizeDeviceId(req.body?.deviceId || req.get('x-device-id'));
    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }
    const settings = getAdSettings();
    if (settings.daily.adFailureMode !== 'allowOnce') {
      return res.status(403).json({
        ok: false,
        data: null,
        error: {
          code: 'require_vip',
          adFailureMode: 'requireVip',
          message: 'Please allow ads to support free TV, watch a rewarded ad for 1 hour VIP, or choose Go VIP.',
        },
      });
    }

    const devHash = hashDevice(deviceId);
    if (getDeviceRevocationStatus(devHash).revoked) {
      expireOpenSessionsForDevice(devHash);
      return res.status(403).json({
        ok: false,
        data: null,
        error: {
          code: 'device_revoked',
          adFailureMode: 'requireVip',
          message: 'Free ad-gate access for this device has been revoked due to policy limits.',
        },
      });
    }
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const nowMs = Date.now();
    const win = getDhakaDayWindow(settings.daily.dayStartHour, nowMs);
    const cutoffMs = nowMs - settings.daily.failAllowOnceDays * 86_400_000;

    const recentFail = get(
      `SELECT last_fail_grant_at FROM daily_passes
       WHERE device_hash = ? AND last_fail_grant_at IS NOT NULL AND last_fail_grant_at >= ?
       ORDER BY last_fail_grant_at DESC LIMIT 1`,
      devHash,
      cutoffMs
    ) as { last_fail_grant_at?: number } | undefined;

    if (recentFail?.last_fail_grant_at) {
      return res.status(403).json({
        ok: false,
        data: null,
        error: {
          code: 'fail_allow_exhausted',
          adFailureMode: 'requireVip',
          message: "Your 7-day ad-block grace pass was already used. Please allow ads to keep M R S TV free, or unlock VIP.",
        },
      });
    }

    const passExpiresMs = win.dayEndMs;
    const passExpiresIso = new Date(passExpiresMs).toISOString();
    const effectivePolicy = resolveEffectiveDailyPolicy(settings, { nowMs });
    const adsRequired = effectivePolicy.effectiveRequiredAdsPerDay;

    tx(() => {
      run(
        `INSERT INTO daily_passes(
           device_hash, ip_hash, day, ads_done, started_at, stage1_at, pass_expires_at,
           fail_grants_used, last_fail_grant_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(device_hash, day) DO UPDATE SET
           ip_hash = excluded.ip_hash,
           ads_done = MAX(daily_passes.ads_done, excluded.ads_done),
           stage1_at = COALESCE(daily_passes.stage1_at, excluded.stage1_at),
           pass_expires_at = excluded.pass_expires_at,
           fail_grants_used = daily_passes.fail_grants_used + 1,
           last_fail_grant_at = excluded.last_fail_grant_at,
           updated_at = excluded.updated_at`,
        devHash,
        ipHash,
        win.day,
        adsRequired,
        nowMs,
        nowMs,
        passExpiresMs,
        nowMs,
        nowMs
      );
      run(
        `INSERT INTO ad_funnel_events(event, tier, day, channel_id, reason, device_hash, ip_hash, created_at)
         VALUES ('blocked_failed', 'daily', ?, NULL, ?, ?, ?, ?)`,
        win.day,
        typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 80) : 'allowOnce_fallback',
        devHash,
        ipHash,
        nowIso()
      );
    });

    const passToken = (issueDailyPassToken as unknown as (opts: Record<string, unknown>) => string)({
      deviceHash: devHash,
      day: win.day,
      adsDone: adsRequired,
      adsRequired,
      expiresAtMs: passExpiresMs,
    });

    return res.json({
      ok: true,
      passToken,
      expiresAt: passExpiresIso,
      tier: 'daily',
      day: win.day,
      dayEndAt: win.dayEndIso,
      message: "We couldn't show the ad. Please allow ads to support us, or try VIP.",
      data: {
        passToken,
        expiresAt: passExpiresIso,
        tier: 'daily',
        day: win.day,
        dayEndAt: win.dayEndIso,
        adsDone: adsRequired,
        adsRequired,
        message: "We couldn't show the ad. Please allow ads to support us, or try VIP.",
      },
      error: null,
    });
  });

  // 3. Batched Free-User Monetag Ad Event Collector: POST /api/ads/event
  router.post('/api/ads/event', rateLimitEvents, (req: Request, res: Response) => {
    if (isVipRequest(req)) {
      return res.json({ ok: true, data: { accepted: 0, ignored: 'vip' }, error: null });
    }
    const cleanEvDev = sanitizeDeviceId(req.body?.deviceId || req.get('x-device-id'));
    if (cleanEvDev && getDeviceRevocationStatus(hashDevice(cleanEvDev)).revoked) {
      return res.json({ ok: true, data: { accepted: 0, ignored: 'device_revoked' }, error: null });
    }

    let bodyObj: Record<string, any> | undefined;
    try {
      bodyObj = assertPlainObjectIfDefined(req.body, 'payload');
    } catch (err: any) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: err?.message || 'Request body must be a JSON object.' },
      });
    }

    const rawEvents = Array.isArray(bodyObj?.events)
      ? bodyObj!.events
      : bodyObj && bodyObj.eventType !== undefined
        ? [bodyObj]
        : null;

    if (!rawEvents || rawEvents.length === 0) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Non-empty events array is required.' },
      });
    }

    const batch = rawEvents.slice(0, 25);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const ts = nowIso();
    const ALLOWED_FORMATS = new Set(['banner', 'sticky', 'popunder', 'interstitial', 'push']);
    const ALLOWED_EVENT_TYPES = new Set(['view', 'click', 'impression']);

    const sanitizedRows: Array<[string, string, string, string, string, string, string]> = [];
    for (const item of batch) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_payload', message: 'Each ad event entry must be a JSON object.' },
        });
      }
      if (typeof item.eventType !== 'string' || !ALLOWED_EVENT_TYPES.has(item.eventType.trim().toLowerCase())) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_payload', message: 'eventType must be view or click.' },
        });
      }
      if (item.format !== undefined && (typeof item.format !== 'string' || !ALLOWED_FORMATS.has(item.format.trim().toLowerCase()))) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_payload', message: 'Unsupported ad format in event payload.' },
        });
      }
      const normalizedType = item.eventType.trim().toLowerCase() === 'click' ? 'click' : 'view';
      const format = typeof item.format === 'string' ? item.format.trim().toLowerCase() : 'banner';
      const placement =
        (typeof item.placement === 'string' ? item.placement : 'general').replace(/[^\w:-]/g, '').slice(0, 64) || 'general';
      const rawZone = typeof item.zoneId === 'string' ? item.zoneId : typeof item.offerId === 'string' ? item.offerId : 'unknown';
      const zoneId = rawZone.replace(/[^\w-]/g, '').slice(0, 64) || 'unknown';
      const network = 'Monetag Direct';
      sanitizedRows.push([normalizedType, format, placement, zoneId, network, ipHash, ts]);
    }

    let inserted = 0;
    tx(() => {
      const stmt = db.prepare(
        `INSERT INTO ad_events(event_type, format, placement, zone_id, network, ip_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const rowArgs of sanitizedRows) {
        stmt.run(...rowArgs);
        inserted += 1;
      }
    });

    return res.json({ ok: true, data: { accepted: inserted }, error: null });
  });

  // 3b. Internal Ad Funnel Telemetry Collector: POST /api/ads/funnel
  const ALLOWED_FUNNEL_EVENTS = new Set([
    'gate_shown',
    'ad_started',
    'ad_completed',
    'closed_early',
    'blocked_failed',
    'continued_to_channel',
    'reward_claimed',
    'vip_clicked_from_gate',
    'left_at_gate',
  ]);
  router.post('/api/ads/funnel', rateLimitEvents, (req: Request, res: Response) => {
    if (isVipRequest(req)) {
      return res.json({ ok: true, data: { accepted: 0, ignored: 'vip' }, error: null });
    }
    const rawList = Array.isArray(req.body?.events)
      ? req.body.events
      : req.body && typeof req.body === 'object' && req.body.event !== undefined
        ? [req.body]
        : null;

    if (!rawList || rawList.length === 0) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'event or events array is required.' },
      });
    }

    const settings = getAdSettings();
    const win = getDhakaDayWindow(settings.daily.dayStartHour);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const cleanDev = sanitizeDeviceId(req.body?.deviceId || req.get('x-device-id'));
    const devHash = cleanDev ? hashDevice(cleanDev) : null;
    if (devHash && getDeviceRevocationStatus(devHash).revoked) {
      return res.json({ ok: true, data: { accepted: 0, ignored: 'device_revoked' }, error: null });
    }
    const ts = nowIso();
    let accepted = 0;

    tx(() => {
      const stmt = db.prepare(
        `INSERT INTO ad_funnel_events(event, tier, day, channel_id, reason, device_hash, ip_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const ev of rawList.slice(0, 20)) {
        const name = typeof ev?.event === 'string' ? ev.event.trim().toLowerCase() : '';
        if (!ALLOWED_FUNNEL_EVENTS.has(name)) continue;
        const tier = ['none', 'daily', 'reward', 'vip'].includes(String(ev?.tier || '').toLowerCase())
          ? String(ev.tier).toLowerCase()
          : 'none';
        const channelId = typeof ev?.channelId === 'string' ? ev.channelId.replace(/[^\w:-]/g, '').slice(0, 64) : null;
        const reason = typeof ev?.reason === 'string' ? ev.reason.replace(/[\r\n]/g, ' ').slice(0, 80) : null;
        stmt.run(name, tier, win.day, channelId, reason, devHash, ipHash, ts);
        accepted += 1;
      }
    });

    return res.json({ ok: true, data: { accepted }, error: null });
  });

  // 4. Admin Monetag Ads Views, Funnel & Reward Report: GET /admin/ads/report & /api/admin/ads/report
  const adsReportHandler = (req: Request, res: Response) => {
    let days: number;
    try {
      days = parseReportDaysParam(req.query.days);
    } catch (err: any) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_query', message: err?.message || 'Invalid days parameter.' },
      });
    }
    const sinceIso = new Date(Date.now() - days * 86400_000).toISOString();
    const settings = getAdSettings();
    const currentWin = getDhakaDayWindow(settings.daily.dayStartHour);

    const totalsRow = get(
      `SELECT
         SUM(CASE WHEN event_type = 'view' THEN 1 ELSE 0 END) AS views,
         SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) AS clicks
       FROM ad_events
       WHERE created_at >= ?`,
      sinceIso
    ) as { views?: number; clicks?: number } | undefined;

    const byDay = all(
      `SELECT substr(created_at, 1, 10) AS day,
              SUM(CASE WHEN event_type = 'view' THEN 1 ELSE 0 END) AS views,
              SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) AS clicks
       FROM ad_events
       WHERE created_at >= ?
       GROUP BY substr(created_at, 1, 10)
       ORDER BY day DESC
       LIMIT 90`,
      sinceIso
    );

    const byFormat = all(
      `SELECT format,
              SUM(CASE WHEN event_type = 'view' THEN 1 ELSE 0 END) AS views,
              SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) AS clicks
       FROM ad_events
       WHERE created_at >= ?
       GROUP BY format
       ORDER BY views DESC, clicks DESC`,
      sinceIso
    );

    const byPlacement = all(
      `SELECT placement,
              SUM(CASE WHEN event_type = 'view' THEN 1 ELSE 0 END) AS views,
              SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) AS clicks
       FROM ad_events
       WHERE created_at >= ?
       GROUP BY placement
       ORDER BY clicks DESC, views DESC
       LIMIT 30`,
      sinceIso
    );

    const byZone = all(
      `SELECT zone_id AS zoneId, network,
              SUM(CASE WHEN event_type = 'view' THEN 1 ELSE 0 END) AS views,
              SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) AS clicks
       FROM ad_events
       WHERE created_at >= ?
       GROUP BY zone_id, network
       ORDER BY clicks DESC, views DESC`,
      sinceIso
    );

    // Internal Gate Funnel Metrics (never fabricates USD earnings)
    const funnelRows = all(
      `SELECT event, COUNT(*) AS cnt
       FROM ad_funnel_events
       WHERE created_at >= ?
       GROUP BY event`,
      sinceIso
    ) as Array<{ event: string; cnt: number }>;
    const funnelMap = Object.fromEntries(funnelRows.map((r) => [r.event, Number(r.cnt || 0)]));

    const gateShown = funnelMap.gate_shown || 0;
    const adStarted = funnelMap.ad_started || 0;
    const adCompleted = funnelMap.ad_completed || 0;
    const closedEarly = funnelMap.closed_early || 0;
    const blockedFailed = funnelMap.blocked_failed || 0;
    const continuedToChannel = funnelMap.continued_to_channel || 0;
    const rewardClaimed = funnelMap.reward_claimed || 0;
    const vipClickedFromGate = funnelMap.vip_clicked_from_gate || 0;
    const leftAtGate = funnelMap.left_at_gate || 0;

    const completionRatePercent =
      adStarted > 0 ? Number(Math.min(100, (adCompleted / adStarted) * 100).toFixed(1)) : 0;
    const dropOffNumerator = leftAtGate + closedEarly;
    const dropOffPercent =
      gateShown > 0
        ? Number(Math.min(100, (dropOffNumerator / gateShown) * 100).toFixed(1))
        : adStarted > 0
          ? Number(Math.min(100, (Math.max(0, adStarted - adCompleted) / adStarted) * 100).toFixed(1))
          : 0;
    const effectivePolicy = resolveEffectiveDailyPolicy(settings, {
      metricsOverride: { gateShown, dropOffPercent },
    });
    const recommendation =
      dropOffPercent > 25
        ? effectivePolicy.dropOffAutoGuardActive
          ? `Gate drop-off is ${dropOffPercent}% (>25%): Auto-Guard is keeping daily gate at 1 short preloaded ad.`
          : 'Gate drop-off exceeds 25%: consider setting REQUIRED_ADS_PER_DAY=1, using Monetag shortest format, or triggering at a smoother natural moment.'
        : effectivePolicy.optimizerReason;

    const dailyPassesToday = get(
      `SELECT COUNT(*) AS passes,
              SUM(CASE WHEN fail_grants_used > 0 THEN 1 ELSE 0 END) AS failGrants
       FROM daily_passes WHERE day = ? AND (ads_done > 0 OR fail_grants_used > 0)`,
      currentWin.day
    ) as { passes?: number; failGrants?: number } | undefined;

    const rewardsPerDay = all(
      `SELECT substr(granted_at, 1, 10) AS day, network, COUNT(*) AS grants
       FROM reward_grants WHERE granted_at >= ?
       GROUP BY substr(granted_at, 1, 10), network
       ORDER BY day DESC LIMIT 90`,
      sinceIso
    );

    const grantsByDevice = all(
      `SELECT device_hash AS deviceHash, COUNT(*) AS grants
       FROM reward_grants WHERE granted_at >= ?
       GROUP BY device_hash
       ORDER BY grants DESC LIMIT 25`,
      sinceIso
    );

    const grantsByIp = all(
      `SELECT ip_hash AS ipHash, COUNT(*) AS grants
       FROM reward_grants WHERE granted_at >= ?
       GROUP BY ip_hash
       ORDER BY grants DESC LIMIT 25`,
      sinceIso
    );

    const suspiciousDevices = all(
      `SELECT device_hash AS deviceHash,
              COUNT(*) AS starts,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claims,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS grants
       FROM reward_sessions
       WHERE created_at >= ?
       GROUP BY device_hash
       HAVING starts >= 5 OR claims >= 3
       ORDER BY starts DESC LIMIT 25`,
      sinceIso
    );

    const peakRewardPairing = getPeakRewardPairingSummary(settings, sinceIso);

    return res.json({
      ok: true,
      data: {
        days,
        totals: {
          views: Number(totalsRow?.views || 0),
          clicks: Number(totalsRow?.clicks || 0),
        },
        funnel: {
          gateShown,
          adStarted,
          adCompleted,
          closedEarly,
          blockedFailed,
          continuedToChannel,
          rewardClaimed,
          vipClickedFromGate,
          leftAtGate,
          completionRatePercent,
          dropOffPercent,
          recommendation,
        },
        daily: {
          day: currentWin.day,
          passesToday: Number(dailyPassesToday?.passes || 0),
          failGrantsToday: Number(dailyPassesToday?.failGrants || 0),
          baseRequiredAdsPerDay: effectivePolicy.baseRequiredAdsPerDay,
          effectiveRequiredAdsPerDay: effectivePolicy.effectiveRequiredAdsPerDay,
          peakMatchWindowActive: effectivePolicy.peakMatchWindowActive,
          dropOffAutoGuardActive: effectivePolicy.dropOffAutoGuardActive,
          autoSnappedToOneAd: effectivePolicy.autoSnappedToOneAd,
          recent48hGateShown: effectivePolicy.recentGateShown,
          recent48hDropOffPercent: effectivePolicy.recentDropOffPercent,
          optimizerReason: effectivePolicy.optimizerReason,
        },
        rewards: {
          rewardsPerDay,
          grantsByDevice,
          grantsByIp,
          suspiciousDevices,
          blacklistedDevices: listBlacklistedDevices({ activeOnly: true, limit: 50 }),
          peakRewardPairing,
        },
        byDay,
        byFormat,
        byPlacement,
        byZone,
        settings,
      },
      error: null,
    });
  };
  router.get('/admin/ads/report', requireAdmin, adsReportHandler);
  router.get('/api/admin/ads/report', requireAdmin, adsReportHandler);

  // 5. Admin Per-Format, Daily Policy & Network Toggles: PUT & POST /admin/ads/config & /api/admin/ads/config
  const updateConfigHandler = (req: Request, res: Response) => {
    try {
      const updated = saveAdSettings(req.body);
      const effectivePolicy = resolveEffectiveDailyPolicy(updated);
      const policyWarning =
        updated.daily.requiredAdsPerDay > 1 && updated.daily.autoDropOffProtect === false
          ? 'Auto Drop-Off Protection is OFF on a 2-ad schedule. Consider keeping it enabled so drop-off spikes above 25% snap back to 1 ad.'
          : null;
      return res.json({
        ok: true,
        data: updated,
        effectivePolicy,
        policyWarning,
        error: null,
      });
    } catch (err: any) {
      if (err instanceof AdPolicyValidationError) {
        return res.status(err.status).json({
          ok: false,
          data: null,
          error: {
            code: err.code,
            message: err.message,
            ...(err.field ? { details: { field: err.field } } : {}),
          },
        });
      }
      return res.status(500).json({
        ok: false,
        data: null,
        error: { code: 'internal_error', message: err?.message || 'Failed to update ad settings' },
      });
    }
  };
  router.put('/admin/ads/config', requireAdmin, updateConfigHandler);
  router.post('/admin/ads/config', requireAdmin, updateConfigHandler);
  router.put('/api/admin/ads/config', requireAdmin, updateConfigHandler);
  router.post('/api/admin/ads/config', requireAdmin, updateConfigHandler);

  // =========================================================================
  // 6. REWARDED 1-HOUR VIP FLOW (/api/rewards/*)
  // =========================================================================
  router.get('/api/rewards/status', (req: Request, res: Response) => {
    const rawDeviceId = req.query.deviceId || req.get('x-device-id');
    const deviceId = sanitizeDeviceId(rawDeviceId);
    const settings = getAdSettings();
    const rewardsCfg = backendConfig.rewards || {
      durationMinutes: 60,
      minWatchMs: 15000,
      cooldownMinutes: 180,
      maxPerDevicePerDay: 3,
      maxPerIpPerDay: 6,
      maxStartsPerIpPerHour: 20,
      unlocksVipChannels: true,
      countsTowardDailyPass: true,
    };

    const { rewardAvailableForUsers: rewardEnabled } = resolveRewardedZoneAndUrl(settings);

    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }

    const activeVip = isVipRequest(req);
    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const nowMs = Date.now();
    try {
      maybeCleanupExpiredRewardArtifacts({ nowMs });
    } catch {
      // Non-fatal opportunistic cleanup
    }

    const eligibility = (evaluateRewardDeviceEligibility as (opts: Record<string, unknown>) => any)({
      deviceHash: devHash,
      ipHash,
      rewardsCfg,
      rewardEnabled,
      activeVip,
      nowMs,
    });

    return res.json({
      ok: true,
      data: {
        eligible: eligibility.eligible,
        reason: eligibility.reason,
        revoked: eligibility.isRevoked,
        blacklisted: eligibility.isRevoked,
        blacklistReason:
          eligibility.blacklistEntry?.reason ||
          (eligibility.isRevoked ? eligibility.revocation.reason : null),
        blacklistExpiresAt: eligibility.blacklistEntry?.expires_at || null,
        activeVip: eligibility.activeVip,
        activeGrant: Boolean(eligibility.activeGrant),
        activeExpiresAt: eligibility.activeGrant?.expires_at || null,
        cooldownMinutes: eligibility.cooldownMinutes,
        availableAt: eligibility.availableAt,
        remainingToday: eligibility.remainingToday,
        maxPerDevicePerDay: eligibility.maxPerDevicePerDay,
        durationMinutes: Number(rewardsCfg.durationMinutes || 60),
        minWatchMs: Math.max(1000, Number(rewardsCfg.minWatchMs ?? 15000)),
        unlocksVipChannels: Boolean(rewardsCfg.unlocksVipChannels ?? true),
        countsTowardDailyPass: Boolean((rewardsCfg as any).countsTowardDailyPass ?? true),
        rewardEnabled,
        testMode: settings.testMode,
      },
      error: null,
    });
  });

  router.post('/api/rewards/start', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Request body must be a JSON object.' },
      });
    }
    const deviceId = sanitizeDeviceId(req.body.deviceId || req.get('x-device-id'));
    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }

    if (req.body.network !== undefined && typeof req.body.network !== 'string') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'unsupported_network', message: 'Reward network must be a string (monetag).' },
      });
    }
    const requestedNetwork = String(req.body.network || 'monetag').trim().toLowerCase();
    if (requestedNetwork !== 'monetag') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'unsupported_network', message: 'Reward network must be monetag.' },
      });
    }

    const settings = getAdSettings();
    const rewardsCfg = backendConfig.rewards || {
      durationMinutes: 60,
      minWatchMs: 15000,
      cooldownMinutes: 180,
      maxPerDevicePerDay: 3,
      maxPerIpPerDay: 6,
      maxStartsPerIpPerHour: 20,
      requirePostback: false,
      unlocksVipChannels: true,
    };

    const activeVip = isVipRequest(req);
    if (activeVip) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'already_vip', message: 'Your VIP pass is already active.' },
      });
    }

    const rewardResolution = resolveRewardedZoneAndUrl(settings);

    if (requestedNetwork === 'monetag' && !rewardResolution.monetagRewardedEnabled) {
      return res.status(403).json({
        ok: false,
        data: null,
        error: {
          code: 'network_rewarded_disabled',
          message: 'Rewarded video format is not enabled on this network yet.',
        },
      });
    }

    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    try {
      maybeCleanupExpiredRewardArtifacts({ nowMs });
    } catch {
      // Non-fatal opportunistic cleanup
    }

    const eligibility = (evaluateRewardDeviceEligibility as (opts: Record<string, unknown>) => any)({
      deviceHash: devHash,
      ipHash,
      rewardsCfg,
      rewardEnabled: rewardResolution.rewardAvailableForUsers,
      activeVip,
      nowMs,
    });

    if (eligibility.isRevoked) {
      expireOpenSessionsForDevice(devHash);
      return res.status(403).json({
        ok: false,
        data: null,
        error: { code: 'device_revoked', message: 'Reward access for this device has been revoked due to policy limits.' },
      });
    }

    if (eligibility.activeGrant) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: {
          code: 'already_active_reward',
          message: 'You already have an active 1-hour free VIP pass.',
          expiresAt: eligibility.activeGrant.expires_at,
        },
      });
    }

    if (eligibility.cooldownMinutes > 0 && eligibility.availableAt) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'reward_cooldown',
          message: `Cooldown active. You can watch another rewarded ad in ${eligibility.cooldownMinutes} minute(s).`,
          retryAfterMinutes: eligibility.cooldownMinutes,
          availableAt: eligibility.availableAt,
        },
      });
    }

    if (eligibility.remainingToday <= 0) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'device_daily_cap',
          message: 'Daily reward limit reached for this device. Try again tomorrow or get a VIP Pass.',
          retryAfterMinutes: 60,
        },
      });
    }

    if (eligibility.ipCountToday >= eligibility.maxPerIpPerDay) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'ip_daily_cap',
          message: 'Daily reward limit reached for this network. Please wait before trying again.',
          retryAfterMinutes: 60,
        },
      });
    }

    const hourAgoIso = new Date(nowMs - 3_600_000).toISOString();
    const ipHourStartsRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_sessions WHERE ip_hash = ? AND created_at >= ?`,
      ipHash,
      hourAgoIso
    ) as { cnt: number };
    if ((ipHourStartsRow?.cnt || 0) >= (rewardsCfg.maxStartsPerIpPerHour || 20)) {
      return res.status(429).json({
        ok: false,
        data: null,
        error: {
          code: 'ip_hourly_start_cap',
          message: 'Too many reward attempts from this network. Please try again later.',
          retryAfterMinutes: 30,
        },
      });
    }

    const nonce = crypto.randomBytes(24).toString('hex');
    const minWatchMs = Math.max(1000, Number(rewardsCfg.minWatchMs ?? 15000));
    const rewardUrl =
      rewardResolution.rewardedUrl ||
      resolveMonetagZoneTargetUrl({
        zoneId: rewardResolution.resolvedZoneId,
        zones: MONETAG_CANONICAL_ZONES,
        fallbackZoneId: MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
      }) ||
      buildMonetagZoneUrl(MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID);

    run(
      `INSERT INTO reward_sessions(nonce, device_hash, ip_hash, network, created_at, status)
       VALUES (?, ?, ?, ?, ?, 'started')`,
      nonce,
      devHash,
      ipHash,
      requestedNetwork,
      now
    );

    return res.json({
      ok: true,
      nonce,
      minWatchMs,
      data: {
        nonce,
        network: requestedNetwork,
        minWatchMs,
        rewardUrl,
        testMode: settings.testMode,
        expiresInSec: 600,
      },
      error: null,
    });
  });

  router.post('/api/rewards/claim', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Request body must be a JSON object.' },
      });
    }
    const nonce = typeof req.body.nonce === 'string' ? req.body.nonce.trim() : '';
    const deviceId = sanitizeDeviceId(req.body.deviceId || req.get('x-device-id'));

    if (!/^[a-f0-9]{16,128}$/i.test(nonce)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_nonce', message: 'Invalid reward session nonce.' },
      });
    }
    if (!deviceId) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device', message: 'Valid device identifier is required.' },
      });
    }

    if (isVipRequest(req)) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'already_vip', message: 'Active VIP pass cannot stack another reward.' },
      });
    }

    const settings = getAdSettings();
    const rewardsCfg = backendConfig.rewards || {
      durationMinutes: 60,
      minWatchMs: 15000,
      cooldownMinutes: 180,
      maxPerDevicePerDay: 3,
      maxPerIpPerDay: 6,
      requirePostback: false,
      countsTowardDailyPass: true,
    };

    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const minWatchMs = Math.max(1000, Number(rewardsCfg.minWatchMs ?? 15000));
    const durationMinutes = Math.max(1, Number(rewardsCfg.durationMinutes ?? 60));
    const countsTowardDaily = Boolean((rewardsCfg as any).countsTowardDailyPass ?? true);

    try {
      const outcome = tx(() => {
        if (getDeviceRevocationStatus(devHash).revoked) {
          expireOpenSessionsForDevice(devHash);
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              403,
              'device_revoked',
              'Reward access for this device has been revoked due to policy limits.'
            ),
          };
        }
        const session = get('SELECT * FROM reward_sessions WHERE nonce = ?', nonce) as any;
        if (!session) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(404, 'session_not_found', 'Reward session not found.'),
          };
        }
        if (getDeviceRevocationStatus(session.device_hash).revoked) {
          expireOpenSessionsForDevice(session.device_hash);
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              403,
              'device_revoked',
              'Reward access for this device has been revoked due to policy limits.'
            ),
          };
        }
        if (session.device_hash !== devHash) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(403, 'device_mismatch', 'Device mismatch for reward session.'),
          };
        }
        const nowMs = Date.now();
        const expiryState = expireStaleRewardSessionIfNeeded(session, { maxAgeMs: 10 * 60_000, nowMs });
        if (expiryState.alreadyUsed) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(409, 'nonce_already_used', 'This reward session has already been claimed.'),
          };
        }
        if (expiryState.expired) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              410,
              'session_expired',
              expiryState.isExpiredStatus
                ? 'Reward session has expired.'
                : 'Reward session expired (older than 10 minutes).'
            ),
          };
        }

        const createdMs = expiryState.createdMs;
        if (!Number.isFinite(createdMs) || !isTimestampExpired(createdMs + minWatchMs, nowMs)) {
          const remainingSec = Math.max(1, getRemainingTimestampSeconds(createdMs + minWatchMs, nowMs));
          return {
            ok: false as const,
            error: new AdPolicyValidationError(
              400,
              'too_early',
              `Ad watch did not reach minimum duration (${remainingSec}s remaining).`
            ),
          };
        }

        if (rewardsCfg.requirePostback && session.status !== 'verified') {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(403, 'postback_required', 'Awaiting network completion verification.'),
          };
        }

        const nowStr = new Date(nowMs).toISOString();
        const activeGrant = get(
          `SELECT id FROM reward_grants WHERE device_hash = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
          devHash,
          nowStr
        ) as { id: number } | undefined;
        if (activeGrant) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(409, 'already_active_reward', 'You already have an active 1-hour free VIP pass.'),
          };
        }

        const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
        const devDayRow = get(
          `SELECT COUNT(*) AS cnt FROM reward_grants WHERE device_hash = ? AND granted_at >= ?`,
          devHash,
          dayAgoIso
        ) as { cnt: number };
        if ((devDayRow?.cnt || 0) >= (rewardsCfg.maxPerDevicePerDay || 3)) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(429, 'device_daily_cap', 'Daily reward limit reached for this device.'),
          };
        }

        const ipDayRow = get(
          `SELECT COUNT(*) AS cnt FROM reward_grants WHERE ip_hash = ? AND granted_at >= ?`,
          ipHash,
          dayAgoIso
        ) as { cnt: number };
        if ((ipDayRow?.cnt || 0) >= (rewardsCfg.maxPerIpPerDay || 6)) {
          return {
            ok: false as const,
            error: new AdPolicyValidationError(429, 'ip_daily_cap', 'Daily reward limit reached for this network.'),
          };
        }

        const expiresMs = nowMs + durationMinutes * 60_000;
        const expiresAt = new Date(expiresMs).toISOString();

        run("UPDATE reward_sessions SET status='claimed', claimed_at=? WHERE id=?", nowStr, session.id);
        const ins = run(
          `INSERT INTO reward_grants(device_hash, ip_hash, network, granted_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
          devHash,
          ipHash,
          session.network,
          nowStr,
          expiresAt
        );

        const gid = Number(ins.lastInsertRowid);
        const expSec = Math.floor(expiresMs / 1000);
        const token = signToken({
          v: 3,
          kind: 'reward',
          gid,
          dev: devHash,
          plan: 'reward1h',
          network: session.network,
          exp: expSec,
        });

        let dailyToken: string | null = null;
        let dailyExpiresAt: string | null = null;
        let dailyDay: string | null = null;
        let dailyAdsRequired: number | null = null;
        if (countsTowardDaily) {
          const win = getDhakaDayWindow(settings.daily.dayStartHour, nowMs);
          const adsRequired = resolveEffectiveDailyPolicy(settings, { nowMs }).effectiveRequiredAdsPerDay;
          run(
            `INSERT INTO daily_passes(device_hash, ip_hash, day, ads_done, started_at, stage1_at, pass_expires_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(device_hash, day) DO UPDATE SET
               ip_hash = excluded.ip_hash,
               ads_done = MAX(daily_passes.ads_done, excluded.ads_done),
               stage1_at = COALESCE(daily_passes.stage1_at, excluded.stage1_at),
               pass_expires_at = excluded.pass_expires_at,
               updated_at = excluded.updated_at`,
            devHash,
            ipHash,
            win.day,
            adsRequired,
            nowMs,
            nowMs,
            win.dayEndMs,
            nowMs
          );
          dailyToken = (issueDailyPassToken as unknown as (opts: Record<string, unknown>) => string)({
            deviceHash: devHash,
            day: win.day,
            adsDone: adsRequired,
            adsRequired,
            expiresAtMs: win.dayEndMs,
          });
          dailyExpiresAt = win.dayEndIso;
          dailyDay = win.day;
          dailyAdsRequired = adsRequired;
        }

        return {
          ok: true as const,
          data: {
            token,
            tier: 'reward' as const,
            plan: 'reward1h',
            network: session.network,
            grantedAt: nowStr,
            expiresAt,
            durationMinutes,
            countedTowardDailyPass: countsTowardDaily,
            dailyToken,
            dailyExpiresAt,
            dailyDay,
            dailyAdsRequired,
            adFailureMode: settings.daily.adFailureMode,
          },
        };
      });

      if (!outcome.ok) {
        throw outcome.error;
      }
      const claimResult = outcome.data;

      return res.json({
        ok: true,
        token: claimResult.token,
        expiresAt: claimResult.expiresAt,
        tier: claimResult.tier,
        dailyToken: claimResult.dailyToken,
        dailyExpiresAt: claimResult.dailyExpiresAt,
        dailyDay: claimResult.dailyDay,
        dailyAdsRequired: claimResult.dailyAdsRequired,
        data: claimResult,
        error: null,
      });
    } catch (err: any) {
      if (err instanceof AdPolicyValidationError) {
        return res.status(err.status).json({
          ok: false,
          data: null,
          error: { code: err.code, message: err.message },
        });
      }
      return res.status(500).json({
        ok: false,
        data: null,
        error: { code: 'claim_failed', message: err?.message || 'Failed to claim reward pass.' },
      });
    }
  });

  // Optional Server-to-Server Postback (never invents undocumented ad network schemas)
  const postbackHandler = (req: Request, res: Response) => {
    let bodyObj: Record<string, any> | undefined;
    if (req.method === 'POST' && req.body !== undefined) {
      try {
        bodyObj = assertPlainObjectIfDefined(req.body, 'payload');
      } catch (err: any) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_payload', message: err?.message || 'Postback body must be a JSON object.' },
        });
      }
    }

    const rawNetwork = bodyObj && 'network' in bodyObj ? bodyObj.network : req.query.network;
    if (rawNetwork !== undefined && typeof rawNetwork !== 'string') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'unsupported_network', message: 'Postback network must be a string (monetag).' },
      });
    }
    const network = (typeof rawNetwork === 'string' ? rawNetwork : 'monetag').trim().toLowerCase();
    if (network !== 'monetag') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'unsupported_network', message: 'Postback network must be monetag.' },
      });
    }
    const secret = String(backendConfig.rewards?.monetagPostbackSecret || '');

    if (!secret) {
      return res.status(503).json({
        ok: false,
        data: null,
        error: { code: 'postback_unconfigured', message: 'Postback secret is not configured on this server.' },
      });
    }

    const rawBodySecret = bodyObj && 'secret' in bodyObj ? bodyObj.secret : req.query.secret;
    if (rawBodySecret !== undefined && typeof rawBodySecret !== 'string') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_payload', message: 'Postback secret must be a string.' },
      });
    }
    const rawNonce = bodyObj && 'nonce' in bodyObj ? bodyObj.nonce : req.query.nonce;
    if (rawNonce !== undefined && typeof rawNonce !== 'string') {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_nonce', message: 'Valid session nonce string is required.' },
      });
    }

    const suppliedToken = String(req.get('x-postback-secret') || (typeof rawBodySecret === 'string' ? rawBodySecret : '') || '').trim();
    const suppliedSig = String(req.get('x-postback-signature') || (typeof req.query.sig === 'string' ? req.query.sig : '') || '').trim();
    const nonce = (typeof rawNonce === 'string' ? rawNonce : '').trim();

    let authorized = safeTimingEqual(suppliedToken, secret);
    if (!authorized && suppliedSig && nonce) {
      const expectedHmac = crypto.createHmac('sha256', secret).update(nonce).digest('hex');
      authorized = safeTimingEqual(suppliedSig, expectedHmac);
    }
    if (!authorized) {
      return res.status(401).json({
        ok: false,
        data: null,
        error: { code: 'unauthorized_postback', message: 'Invalid postback signature or token.' },
      });
    }

    if (!/^[a-f0-9]{16,128}$/i.test(nonce)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_nonce', message: 'Valid session nonce is required.' },
      });
    }

    const session = get('SELECT id, status, device_hash, created_at FROM reward_sessions WHERE nonce = ?', nonce) as
      | { id: number; status: string; device_hash: string; created_at: string }
      | undefined;
    if (!session) {
      return res.status(404).json({
        ok: false,
        data: null,
        error: { code: 'session_not_found', message: 'Reward session not found.' },
      });
    }
    if (getDeviceRevocationStatus(session.device_hash).revoked) {
      expireOpenSessionsForDevice(session.device_hash);
      return res.status(403).json({
        ok: false,
        data: null,
        error: { code: 'device_revoked', message: 'Reward access for this device has been revoked.' },
      });
    }
    const staleCheck = expireStaleRewardSessionIfNeeded(session, { maxAgeMs: 10 * 60_000 });
    if (staleCheck.alreadyUsed) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'nonce_already_used', message: 'This reward session has already been claimed.' },
      });
    }
    if (staleCheck.expired) {
      return res.status(410).json({
        ok: false,
        data: null,
        error: {
          code: 'session_expired',
          message: staleCheck.isExpiredStatus
            ? 'Reward session has expired.'
            : 'Reward session expired (older than 10 minutes).',
        },
      });
    }

    if (session.status === 'started') {
      run("UPDATE reward_sessions SET status='verified', verified_at=? WHERE id=? AND status='started'", nowIso(), session.id);
    }
    return res.json({ ok: true, data: { nonce, verified: true }, error: null });
  };
  router.post('/api/rewards/postback', postbackHandler);
  router.get('/api/rewards/postback', postbackHandler);

  // =========================================================================
  // 7. ADMIN REWARD REPORTING & CONTROLS (/admin/rewards/* + /api/admin/rewards/*)
  // =========================================================================
  const rewardsReportHandler = (req: Request, res: Response) => {
    let days: number;
    try {
      days = parseReportDaysParam(req.query.days);
    } catch (err: any) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_query', message: err?.message || 'Invalid days parameter.' },
      });
    }
    const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
    const now = nowIso();

    const startsRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_sessions WHERE created_at >= ?`,
      sinceIso
    ) as { cnt: number };
    const claimsRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE granted_at >= ?`,
      sinceIso
    ) as { cnt: number };
    const activeRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE revoked_at IS NULL AND expires_at > ?`,
      now
    ) as { cnt: number };

    const grantsPerDay = all(
      `SELECT substr(granted_at, 1, 10) AS day, network, COUNT(*) AS grants
       FROM reward_grants WHERE granted_at >= ?
       GROUP BY substr(granted_at, 1, 10), network
       ORDER BY day DESC LIMIT 90`,
      sinceIso
    );

    const perNetwork = all(
      `SELECT s.network AS network,
              COUNT(*) AS starts,
              SUM(CASE WHEN s.status = 'claimed' THEN 1 ELSE 0 END) AS claims
       FROM reward_sessions s
       WHERE s.created_at >= ?
       GROUP BY s.network`,
      sinceIso
    );

    const suspiciousDevices = all(
      `SELECT device_hash AS deviceHash,
              COUNT(*) AS starts,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claims,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS grants
       FROM reward_sessions
       WHERE created_at >= ?
       GROUP BY device_hash
       HAVING starts >= 5 OR claims >= 3
       ORDER BY starts DESC LIMIT 25`,
      sinceIso
    );

    const suspiciousIps = all(
      `SELECT ip_hash AS ipHash,
              COUNT(*) AS starts,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claims
       FROM reward_sessions
       WHERE created_at >= ?
       GROUP BY ip_hash
       HAVING starts >= 8 OR claims >= 4
       ORDER BY starts DESC LIMIT 25`,
      sinceIso
    );

    const starts = Number(startsRow?.cnt || 0);
    const claims = Number(claimsRow?.cnt || 0);
    const claimRatePct = starts > 0 ? Number(((claims / starts) * 100).toFixed(1)) : 0;
    const activeGrants = Number(activeRow?.cnt || 0);

    const activeBlacklistedDevices = listBlacklistedDevices({ activeOnly: true, limit: 50 });

    const currentSettings = getAdSettings();
    const peakRewardPairing = getPeakRewardPairingSummary(currentSettings, sinceIso);

    return res.json({
      ok: true,
      data: {
        days,
        starts,
        claims,
        claimRatePct,
        activeGrants,
        blacklistedDevicesCount: activeBlacklistedDevices.length,
        totals: {
          starts,
          claims,
          claimRatePercent: claimRatePct,
          activeGrantsNow: activeGrants,
        },
        grantsPerDay,
        perNetwork,
        suspiciousDevices,
        suspiciousIps,
        blacklistedDevices: activeBlacklistedDevices,
        peakRewardPairing,
        settings: currentSettings,
      },
      error: null,
    });
  };
  router.get('/admin/rewards/report', requireAdmin, rewardsReportHandler);
  router.get('/api/admin/rewards/report', requireAdmin, rewardsReportHandler);

  const rewardsRevokeHandler = (req: Request, res: Response) => {
    const deviceHash = typeof req.body?.deviceHash === 'string' ? req.body.deviceHash.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{16,64}$/i.test(deviceHash)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device_hash', message: 'Valid deviceHash is required.' },
      });
    }
    const rawReason = req.body?.reason;
    const reason = typeof rawReason === 'string' && rawReason.trim()
      ? rawReason.trim().slice(0, 200)
      : 'admin_revoked';
    const rawSource = req.body?.source;
    const source = typeof rawSource === 'string' && rawSource.trim()
      ? rawSource.trim().slice(0, 32)
      : 'admin';

    let expiresAt: string | null = null;
    if (req.body?.expiresAt !== undefined && req.body.expiresAt !== null && req.body.expiresAt !== '') {
      if (typeof req.body.expiresAt !== 'string') {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_expires_at', message: 'expiresAt must be a valid ISO timestamp.' },
        });
      }
      const parsedMs = parseTimestampMs(req.body.expiresAt);
      if (!Number.isFinite(parsedMs) || isTimestampExpired(parsedMs)) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_expires_at', message: 'expiresAt must be a future ISO timestamp.' },
        });
      }
      expiresAt = new Date(parsedMs).toISOString();
    }

    const revoked = (blacklistDevice as (opts: Record<string, unknown>) => any)({
      deviceHash,
      reason,
      source,
      revokedBy: 'admin',
      expiresAt,
    });

    return res.json({
      ok: true,
      data: {
        deviceHash: revoked.deviceHash,
        revokedGrants: revoked.revokedGrants,
        revokedDailyPasses: revoked.revokedDailyPasses,
        blacklisted: true,
        reason: revoked.reason,
        expiresAt: revoked.expiresAt,
        blacklistedAt: revoked.blacklistedAt,
      },
      error: null,
    });
  };
  router.post('/admin/rewards/revoke', requireAdmin, rewardsRevokeHandler);
  router.post('/api/admin/rewards/revoke', requireAdmin, rewardsRevokeHandler);

  const rewardsUnrevokeHandler = (req: Request, res: Response) => {
    const deviceHash = typeof req.body?.deviceHash === 'string' ? req.body.deviceHash.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{16,64}$/i.test(deviceHash)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device_hash', message: 'Valid deviceHash is required.' },
      });
    }
    const result = unblacklistDevice(deviceHash, 'admin');
    return res.json({
      ok: true,
      data: result,
      error: null,
    });
  };
  router.post('/admin/rewards/unrevoke', requireAdmin, rewardsUnrevokeHandler);
  router.post('/api/admin/rewards/unrevoke', requireAdmin, rewardsUnrevokeHandler);

  const rewardsToggleHandler = (req: Request, res: Response) => {
    try {
      const body = assertPlainObjectIfDefined(req.body, 'payload');
      if (!body) {
        throw new AdPolicyValidationError(400, 'invalid_ad_config', 'Toggle payload must be a JSON object.');
      }
      assertAllowedKeys(body, ALLOWED_REWARD_TOGGLE_KEYS, 'rewards toggle');

      const network = typeof body.network === 'string' ? body.network.trim().toLowerCase() : '';
      const enabled = body.enabled;
      const showRegularAds = body.showRegularAds;
      const hasShowFn = 'showFn' in body;
      const hasZoneId = 'zoneId' in body;
      const hasUrl = 'url' in body || 'rewardedUrl' in body;

      if (network !== 'monetag') {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_network', message: 'network must be monetag.' },
        });
      }

      if (enabled === undefined && showRegularAds === undefined && !hasShowFn && !hasZoneId && !hasUrl) {
        throw new AdPolicyValidationError(
          400,
          'invalid_ad_config',
          'At least one toggle field (enabled, showRegularAds, showFn, zoneId, or url) is required.'
        );
      }

      let nextRewardedUrlInput: unknown = undefined;
      if ('url' in body && 'rewardedUrl' in body) {
        const u1 = validateRewardedUrlInput(body.url, null, true, 'url');
        const u2 = validateRewardedUrlInput(body.rewardedUrl, null, true, 'rewardedUrl');
        if (u1 !== u2) {
          throw new AdPolicyValidationError(
            400,
            'invalid_rewarded_url',
            'url and rewardedUrl must match when both are provided.',
            'url'
          );
        }
        nextRewardedUrlInput = u1;
      } else if ('url' in body) {
        nextRewardedUrlInput = body.url;
      } else if ('rewardedUrl' in body) {
        nextRewardedUrlInput = body.rewardedUrl;
      }

      const current = getAdSettings();
      const updated = saveAdSettings({
        monetag: {
          ...(showRegularAds !== undefined ? { showRegularAds } : {}),
          rewarded: {
            ...current.monetag.rewarded,
            ...(enabled !== undefined ? { enabled } : {}),
            ...(hasShowFn ? { showFn: body.showFn } : {}),
            ...(hasZoneId ? { zoneId: body.zoneId } : {}),
            ...(hasUrl ? { url: nextRewardedUrlInput as string | null } : {}),
          },
        },
      });
      return res.json({ ok: true, data: updated, error: null });
    } catch (err: any) {
      if (err instanceof AdPolicyValidationError) {
        return res.status(err.status).json({
          ok: false,
          data: null,
          error: {
            code: err.code,
            message: err.message,
            ...(err.field ? { details: { field: err.field } } : {}),
          },
        });
      }
      return res.status(500).json({
        ok: false,
        data: null,
        error: { code: 'toggle_failed', message: err?.message || 'Failed to toggle network settings.' },
      });
    }
  };
  router.post('/admin/rewards/toggle', requireAdmin, rewardsToggleHandler);
  router.post('/api/admin/rewards/toggle', requireAdmin, rewardsToggleHandler);

  const rewardsCleanupHandler = (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const retentionDaysRaw = body.retentionDays ?? req.query.retentionDays;
    const artifactRetentionDaysRaw = body.artifactRetentionDays ?? req.query.artifactRetentionDays;

    let retentionDays = 7;
    if (retentionDaysRaw !== undefined && retentionDaysRaw !== null && retentionDaysRaw !== '') {
      const parsed = Number.parseInt(String(retentionDaysRaw), 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 90) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_retention_days', message: 'retentionDays must be an integer between 1 and 90.' },
        });
      }
      retentionDays = parsed;
    }

    let artifactRetentionDays = 90;
    if (artifactRetentionDaysRaw !== undefined && artifactRetentionDaysRaw !== null && artifactRetentionDaysRaw !== '') {
      const parsed = Number.parseInt(String(artifactRetentionDaysRaw), 10);
      if (!Number.isFinite(parsed) || parsed < 7 || parsed > 365) {
        return res.status(400).json({
          ok: false,
          data: null,
          error: {
            code: 'invalid_artifact_retention_days',
            message: 'artifactRetentionDays must be an integer between 7 and 365.',
          },
        });
      }
      artifactRetentionDays = parsed;
    }

    const cleanupResult = cleanupExpiredRewardArtifacts({
      retentionDays,
      artifactRetentionDays,
    });
    return res.json({ ok: true, data: cleanupResult, error: null });
  };
  router.post('/admin/rewards/cleanup', requireAdmin, rewardsCleanupHandler);
  router.post('/api/admin/rewards/cleanup', requireAdmin, rewardsCleanupHandler);

  return router;
}
