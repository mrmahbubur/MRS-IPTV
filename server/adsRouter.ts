import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import { db, get, all, run, nowIso, tx } from './mrs-iptv-backend/src/db.js';
import { getEntitlementStatus, hashDevice, sanitizeDeviceId, signToken } from './mrs-iptv-backend/src/redeem.js';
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
  validateMonetagZoneId,
  validateMonetagVerificationId,
  MonetagConfigValidationError,
  isValidShowFnIdentifier,
  validateRewardedSnippetStrict,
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

export interface AdSettings {
  formats: {
    banner: boolean;
    sticky: boolean;
    popunder: boolean;
    interstitial: boolean;
    push: boolean;
  };
  testMode: boolean;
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
    };
  };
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

const DEFAULT_AD_SETTINGS: AdSettings = {
  formats: {
    banner: typeof backendConfig.rewards?.monetagBannerEnabled === 'boolean' ? backendConfig.rewards.monetagBannerEnabled : true,
    sticky: typeof backendConfig.rewards?.monetagStickyEnabled === 'boolean' ? backendConfig.rewards.monetagStickyEnabled : true,
    popunder: Boolean(backendConfig.rewards?.monetagPopunderEnabled),
    interstitial: typeof backendConfig.rewards?.monetagInterstitialEnabled === 'boolean' ? backendConfig.rewards.monetagInterstitialEnabled : true,
    push: Boolean(backendConfig.rewards?.monetagPushEnabled),
  },
  testMode: typeof backendConfig.rewards?.adsTestMode === 'boolean' ? backendConfig.rewards.adsTestMode : false,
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
    },
  },
};

export function getAdSettings(): AdSettings {
  try {
    const row = get('SELECT value_json FROM ad_settings WHERE key = ?', 'config') as { value_json?: string } | undefined;
    if (row?.value_json) {
      const parsed = JSON.parse(row.value_json);
      const parsedCaps = parsed.monetag?.caps || {};
      const parsedVerId = sanitizeMonetagVerificationIdStrict(parsed.monetag?.verificationId);
      const parsedVigZone = sanitizeZoneId(parsed.monetag?.vignetteZoneId);
      const parsedIntZone = sanitizeZoneId(parsed.monetag?.interstitialZoneId);
      const parsedPopZone = sanitizeZoneId(parsed.monetag?.popunderZoneId);
      if (
        (parsed.monetag?.verificationId !== undefined && !parsedVerId) ||
        (parsed.monetag?.vignetteZoneId !== undefined && !parsedVigZone) ||
        (parsed.monetag?.interstitialZoneId !== undefined && !parsedIntZone) ||
        (parsed.monetag?.popunderZoneId !== undefined && !parsedPopZone)
      ) {
        console.warn('[adsRouter] Stored ad_settings contained invalid Monetag ID(s); using defaults where invalid.');
      }
      return {
        formats: {
          banner: typeof parsed.formats?.banner === 'boolean' ? parsed.formats.banner : DEFAULT_AD_SETTINGS.formats.banner,
          sticky: typeof parsed.formats?.sticky === 'boolean' ? parsed.formats.sticky : DEFAULT_AD_SETTINGS.formats.sticky,
          popunder: typeof parsed.formats?.popunder === 'boolean' ? parsed.formats.popunder : DEFAULT_AD_SETTINGS.formats.popunder,
          interstitial: typeof parsed.formats?.interstitial === 'boolean' ? parsed.formats.interstitial : DEFAULT_AD_SETTINGS.formats.interstitial,
          push: typeof parsed.formats?.push === 'boolean' ? parsed.formats.push : DEFAULT_AD_SETTINGS.formats.push,
        },
        testMode: typeof parsed.testMode === 'boolean' ? parsed.testMode : DEFAULT_AD_SETTINGS.testMode,
        monetag: {
          verificationId: parsedVerId || DEFAULT_AD_SETTINGS.monetag.verificationId,
          vignetteZoneId: parsedVigZone || DEFAULT_AD_SETTINGS.monetag.vignetteZoneId,
          interstitialZoneId: parsedIntZone || DEFAULT_AD_SETTINGS.monetag.interstitialZoneId,
          popunderZoneId: parsedPopZone || DEFAULT_AD_SETTINGS.monetag.popunderZoneId,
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
                ? sanitizeZoneId(parsed.monetag.rewarded.zoneId)
                : DEFAULT_AD_SETTINGS.monetag.rewarded.zoneId,
          },
        },
      };
    }
  } catch (err: any) {
    console.warn('[adsRouter] Failed to read stored ad_settings; falling back to defaults:', err?.message || err);
  }
  return JSON.parse(JSON.stringify(DEFAULT_AD_SETTINGS));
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

function validateBooleanField(raw: unknown, fallback: boolean, fieldName: string): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') {
    throw new AdPolicyValidationError(400, 'invalid_ad_config', `${fieldName} must be a boolean.`);
  }
  return raw;
}

const ALLOWED_ROOT_CONFIG_KEYS = new Set(['formats', 'testMode', 'monetag']);
const ALLOWED_FORMATS_KEYS = new Set(['banner', 'sticky', 'popunder', 'interstitial', 'push']);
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
const ALLOWED_REWARDED_KEYS = new Set(['enabled', 'snippet', 'showFn', 'zoneId']);
const ALLOWED_REWARD_TOGGLE_KEYS = new Set(['network', 'enabled', 'showRegularAds', 'showFn', 'zoneId']);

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
    testMode: validateBooleanField(partial.testMode, current.testMode, 'testMode'),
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
          inRewarded && 'snippet' in inRewarded
            ? sanitizeRewardedSnippet(inRewarded.snippet)
            : current.monetag.rewarded.snippet,
        showFn:
          inRewarded && 'showFn' in inRewarded
            ? sanitizeShowFn(inRewarded.showFn)
            : current.monetag.rewarded.showFn,
        zoneId:
          inRewarded && 'zoneId' in inRewarded
            ? validateZoneIdInput(inRewarded.zoneId, null, true, 'monetag.rewarded.zoneId')
            : current.monetag.rewarded.zoneId,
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
  const secret = backendConfig.signingSecret || 'mrs-iptv-ad-ip-hmac';
  return crypto.createHmac('sha256', secret).update(String(ip || 'unknown')).digest('hex').slice(0, 32);
}

function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isVipRequest(req: Request): boolean {
  try {
    const auth = req.get('authorization') || '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const token = bearer || String(req.get('x-vip-token') || '');
    if (!token) return false;
    const rawDeviceId = req.get('x-device-id') || (typeof req.query.deviceId === 'string' ? req.query.deviceId : '');
    const deviceId = sanitizeDeviceId(rawDeviceId);
    if (!deviceId) return false;
    const r = getEntitlementStatus({ token, deviceId });
    return Boolean(r?.ok && r?.active);
  } catch {
    return false;
  }
}

export function createAdsRouter() {
  const router = express.Router();

  // Simple in-memory rate limiter for /api/ads/event (max 60 requests per minute per IP)
  const eventBuckets = new Map<string, { count: number; resetAt: number }>();
  const rateLimitEvents = (req: Request, res: Response, next: express.NextFunction) => {
    const ip = getTrustedClientIp(req);
    const now = Date.now();
    const bucket = eventBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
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
    };
    const safeShowFn = trySanitizeShowFnEnv(settings.monetag.rewarded.showFn);
    const monetagRewardedEnabled = Boolean(
      settings.monetag.rewarded.enabled &&
      (settings.testMode || settings.monetag.rewarded.snippet || safeShowFn)
    );
    const verificationId =
      sanitizeMonetagVerificationIdStrict(settings.monetag.verificationId) || MONETAG_DEFAULT_VERIFICATION_ID;
    const vignetteZoneId = sanitizeZoneId(settings.monetag.vignetteZoneId) || MONETAG_DEFAULT_VIGNETTE_ZONE_ID;
    const interstitialZoneId = sanitizeZoneId(settings.monetag.interstitialZoneId) || MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID;
    const popunderZoneId = sanitizeZoneId(settings.monetag.popunderZoneId) || MONETAG_DEFAULT_POPUNDER_ZONE_ID;
    const rewardedZoneId = sanitizeZoneId(settings.monetag.rewarded.zoneId);

    res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=45');
    return res.json({
      ok: true,
      data: {
        formats: settings.formats,
        testMode: settings.testMode,
        monetag: {
          verificationId,
          vignetteZoneId,
          interstitialZoneId,
          popunderZoneId,
          vignette: {
            zoneId: vignetteZoneId,
            url: buildMonetagZoneUrl(vignetteZoneId),
          },
          interstitial: {
            zoneId: interstitialZoneId,
            url: buildMonetagZoneUrl(interstitialZoneId),
          },
          popunder: {
            zoneId: popunderZoneId,
            url: buildMonetagZoneUrl(popunderZoneId),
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
          rewardedZoneId: monetagRewardedEnabled ? rewardedZoneId : null,
          caps: toRuntimeCaps(settings.monetag.caps),
          capPolicy: settings.monetag.caps,
        },
        rewards: {
          durationMinutes: rewardsCfg.durationMinutes,
          minWatchMs: rewardsCfg.minWatchMs,
          cooldownMinutes: rewardsCfg.cooldownMinutes,
          maxPerDevicePerDay: rewardsCfg.maxPerDevicePerDay,
          unlocksVipChannels: Boolean(rewardsCfg.unlocksVipChannels),
          anyRewardedAvailable: monetagRewardedEnabled,
        },
      },
      error: null,
    });
  });

  // 2. Batched Free-User Monetag Ad Event Collector: POST /api/ads/event
  router.post('/api/ads/event', rateLimitEvents, (req: Request, res: Response) => {
    if (isVipRequest(req)) {
      return res.json({ ok: true, data: { accepted: 0, ignored: 'vip' }, error: null });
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

  // 3. Admin Monetag Ads Views/Clicks Report: GET /api/admin/ads/report
  router.get('/api/admin/ads/report', requireAdmin, (req: Request, res: Response) => {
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

    return res.json({
      ok: true,
      data: {
        days,
        totals: {
          views: Number(totalsRow?.views || 0),
          clicks: Number(totalsRow?.clicks || 0),
        },
        byDay,
        byFormat,
        byPlacement,
        byZone,
        settings: getAdSettings(),
      },
      error: null,
    });
  });

  // 5. Admin Per-Format & Network Toggles: PUT & POST /api/admin/ads/config
  const updateConfigHandler = (req: Request, res: Response) => {
    try {
      const updated = saveAdSettings(req.body);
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
        error: { code: 'internal_error', message: err?.message || 'Failed to update ad settings' },
      });
    }
  };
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
    };

    const rewardEnabled = Boolean(
      settings.monetag.rewarded.enabled &&
      (settings.testMode || settings.monetag.rewarded.snippet || settings.monetag.rewarded.showFn)
    );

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
    const now = new Date(nowMs).toISOString();
    const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();

    const activeGrant = get(
      `SELECT id, network, granted_at, expires_at FROM reward_grants
       WHERE device_hash = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`,
      devHash,
      now
    ) as { id: number; network: string; granted_at: string; expires_at: string } | undefined;

    const latestGrant = get(
      `SELECT expires_at, revoked_at FROM reward_grants
       WHERE device_hash = ? ORDER BY id DESC LIMIT 1`,
      devHash
    ) as { expires_at: string; revoked_at: string | null } | undefined;

    const devDayRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE device_hash = ? AND granted_at >= ?`,
      devHash,
      dayAgoIso
    ) as { cnt: number };
    const ipDayRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE ip_hash = ? AND granted_at >= ?`,
      ipHash,
      dayAgoIso
    ) as { cnt: number };

    const maxPerDevicePerDay = Number(rewardsCfg.maxPerDevicePerDay || 3);
    const maxPerIpPerDay = Number(rewardsCfg.maxPerIpPerDay || 6);
    const devCountToday = Number(devDayRow?.cnt || 0);
    const ipCountToday = Number(ipDayRow?.cnt || 0);
    const remainingToday = Math.max(0, maxPerDevicePerDay - devCountToday);

    let cooldownMinutes = 0;
    let availableAt: string | null = null;
    if (!activeGrant && latestGrant && !latestGrant.revoked_at) {
      const cooldownMs = Math.max(0, Number(rewardsCfg.cooldownMinutes || 180)) * 60_000;
      const availMs = Date.parse(latestGrant.expires_at) + cooldownMs;
      if (cooldownMs > 0 && nowMs < availMs) {
        cooldownMinutes = Math.max(1, Math.ceil((availMs - nowMs) / 60_000));
        availableAt = new Date(availMs).toISOString();
      }
    }

    let eligible = true;
    let reason: string | null = null;
    if (activeVip || activeGrant) {
      eligible = false;
      reason = 'vip_active';
    } else if (!rewardEnabled) {
      eligible = false;
      reason = 'reward_disabled';
    } else if (latestGrant?.revoked_at) {
      eligible = false;
      reason = 'device_revoked';
    } else if (cooldownMinutes > 0) {
      eligible = false;
      reason = 'reward_cooldown';
    } else if (remainingToday <= 0) {
      eligible = false;
      reason = 'device_daily_cap';
    } else if (ipCountToday >= maxPerIpPerDay) {
      eligible = false;
      reason = 'ip_daily_cap';
    }

    return res.json({
      ok: true,
      data: {
        eligible,
        reason,
        activeVip,
        activeGrant: Boolean(activeGrant),
        activeExpiresAt: activeGrant?.expires_at || null,
        cooldownMinutes,
        availableAt,
        remainingToday,
        maxPerDevicePerDay,
        durationMinutes: Number(rewardsCfg.durationMinutes || 60),
        minWatchMs: Math.max(1000, Number(rewardsCfg.minWatchMs ?? 15000)),
        unlocksVipChannels: Boolean(rewardsCfg.unlocksVipChannels ?? true),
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
    const deviceId = sanitizeDeviceId(req.body.deviceId);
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

    if (!settings.testMode && requestedNetwork === 'monetag') {
      const hasConfig = Boolean(
        settings.monetag.rewarded.enabled &&
        (settings.monetag.rewarded.snippet || settings.monetag.rewarded.showFn)
      );
      if (!hasConfig) {
        return res.status(403).json({
          ok: false,
          data: null,
          error: {
            code: 'network_rewarded_disabled',
            message: 'Rewarded video format is not enabled on this network yet.',
          },
        });
      }
    }

    // Reject if caller already has an active paid VIP or active reward pass
    if (isVipRequest(req)) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: { code: 'already_vip', message: 'Your VIP pass is already active.' },
      });
    }

    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    const activeGrant = get(
      `SELECT id, expires_at FROM reward_grants
       WHERE device_hash = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`,
      devHash,
      now
    ) as { id: number; expires_at: string } | undefined;

    if (activeGrant) {
      return res.status(409).json({
        ok: false,
        data: null,
        error: {
          code: 'already_active_reward',
          message: 'You already have an active 1-hour free VIP pass.',
          expiresAt: activeGrant.expires_at,
        },
      });
    }

    // Cooldown after expiry (default 180 min)
    const latestGrant = get(
      `SELECT expires_at, revoked_at FROM reward_grants
       WHERE device_hash = ? ORDER BY id DESC LIMIT 1`,
      devHash
    ) as { expires_at: string; revoked_at: string | null } | undefined;

    if (latestGrant) {
      if (latestGrant.revoked_at) {
        return res.status(403).json({
          ok: false,
          data: null,
          error: { code: 'device_revoked', message: 'Reward access for this device has been revoked due to policy limits.' },
        });
      }
      const cooldownMs = Math.max(0, Number(rewardsCfg.cooldownMinutes || 180)) * 60_000;
      const availableAtMs = Date.parse(latestGrant.expires_at) + cooldownMs;
      if (cooldownMs > 0 && nowMs < availableAtMs) {
        const waitMinutes = Math.max(1, Math.ceil((availableAtMs - nowMs) / 60_000));
        return res.status(429).json({
          ok: false,
          data: null,
          error: {
            code: 'reward_cooldown',
            message: `Cooldown active. You can watch another rewarded ad in ${waitMinutes} minute(s).`,
            retryAfterMinutes: waitMinutes,
            availableAt: new Date(availableAtMs).toISOString(),
          },
        });
      }
    }

    const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
    const hourAgoIso = new Date(nowMs - 3_600_000).toISOString();

    const devDayRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE device_hash = ? AND granted_at >= ?`,
      devHash,
      dayAgoIso
    ) as { cnt: number };
    if ((devDayRow?.cnt || 0) >= (rewardsCfg.maxPerDevicePerDay || 3)) {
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

    const ipDayRow = get(
      `SELECT COUNT(*) AS cnt FROM reward_grants WHERE ip_hash = ? AND granted_at >= ?`,
      ipHash,
      dayAgoIso
    ) as { cnt: number };
    if ((ipDayRow?.cnt || 0) >= (rewardsCfg.maxPerIpPerDay || 6)) {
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
      data: {
        nonce,
        network: requestedNetwork,
        minWatchMs,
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
    const deviceId = sanitizeDeviceId(req.body.deviceId);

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
    };

    const devHash = hashDevice(deviceId);
    const ipHash = hashClientIp(getTrustedClientIp(req));
    const minWatchMs = Math.max(1000, Number(rewardsCfg.minWatchMs ?? 15000));
    const durationMinutes = Math.max(1, Number(rewardsCfg.durationMinutes ?? 60));

    try {
      const claimResult = tx(() => {
        const session = get('SELECT * FROM reward_sessions WHERE nonce = ?', nonce) as any;
        if (!session) {
          throw new AdPolicyValidationError(404, 'session_not_found', 'Reward session not found.');
        }
        if (session.device_hash !== devHash) {
          throw new AdPolicyValidationError(403, 'device_mismatch', 'Device mismatch for reward session.');
        }
        if (session.status === 'claimed') {
          throw new AdPolicyValidationError(409, 'nonce_already_used', 'This reward session has already been claimed.');
        }
        if (session.status === 'expired') {
          throw new AdPolicyValidationError(410, 'session_expired', 'Reward session has expired.');
        }

        const nowMs = Date.now();
        const createdMs = Date.parse(session.created_at);
        if (Number.isNaN(createdMs) || nowMs - createdMs > 10 * 60_000) {
          run("UPDATE reward_sessions SET status='expired' WHERE id=?", session.id);
          throw new AdPolicyValidationError(410, 'session_expired', 'Reward session expired (older than 10 minutes).');
        }

        const elapsedMs = nowMs - createdMs;
        if (elapsedMs < minWatchMs) {
          const remainingMs = Math.max(1, minWatchMs - elapsedMs);
          throw new AdPolicyValidationError(
            400,
            'too_early',
            `Ad watch did not reach minimum duration (${Math.ceil(remainingMs / 1000)}s remaining).`
          );
        }

        if (rewardsCfg.requirePostback && !settings.testMode && session.status !== 'verified') {
          throw new AdPolicyValidationError(403, 'postback_required', 'Awaiting network completion verification.');
        }

        const nowStr = new Date(nowMs).toISOString();
        const activeGrant = get(
          `SELECT id FROM reward_grants WHERE device_hash = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
          devHash,
          nowStr
        ) as { id: number } | undefined;
        if (activeGrant) {
          throw new AdPolicyValidationError(409, 'already_active_reward', 'You already have an active 1-hour free VIP pass.');
        }

        const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
        const devDayRow = get(
          `SELECT COUNT(*) AS cnt FROM reward_grants WHERE device_hash = ? AND granted_at >= ?`,
          devHash,
          dayAgoIso
        ) as { cnt: number };
        if ((devDayRow?.cnt || 0) >= (rewardsCfg.maxPerDevicePerDay || 3)) {
          throw new AdPolicyValidationError(429, 'device_daily_cap', 'Daily reward limit reached for this device.');
        }

        const ipDayRow = get(
          `SELECT COUNT(*) AS cnt FROM reward_grants WHERE ip_hash = ? AND granted_at >= ?`,
          ipHash,
          dayAgoIso
        ) as { cnt: number };
        if ((ipDayRow?.cnt || 0) >= (rewardsCfg.maxPerIpPerDay || 6)) {
          throw new AdPolicyValidationError(429, 'ip_daily_cap', 'Daily reward limit reached for this network.');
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

        return {
          token,
          plan: 'reward1h',
          network: session.network,
          grantedAt: nowStr,
          expiresAt,
          durationMinutes,
        };
      });

      return res.json({ ok: true, data: claimResult, error: null });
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

    const session = get('SELECT id, status FROM reward_sessions WHERE nonce = ?', nonce) as { id: number; status: string } | undefined;
    if (!session) {
      return res.status(404).json({
        ok: false,
        data: null,
        error: { code: 'session_not_found', message: 'Reward session not found.' },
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

    return res.json({
      ok: true,
      data: {
        days,
        starts,
        claims,
        claimRatePct,
        activeGrants,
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
        settings: getAdSettings(),
      },
      error: null,
    });
  };
  router.get('/admin/rewards/report', requireAdmin, rewardsReportHandler);
  router.get('/api/admin/rewards/report', requireAdmin, rewardsReportHandler);

  const rewardsRevokeHandler = (req: Request, res: Response) => {
    const deviceHash = typeof req.body?.deviceHash === 'string' ? req.body.deviceHash.trim() : '';
    if (!/^[a-f0-9]{16,64}$/i.test(deviceHash)) {
      return res.status(400).json({
        ok: false,
        data: null,
        error: { code: 'invalid_device_hash', message: 'Valid deviceHash is required.' },
      });
    }
    const result = run(
      `UPDATE reward_grants SET revoked_at = ? WHERE device_hash = ? AND revoked_at IS NULL`,
      nowIso(),
      deviceHash
    );
    return res.json({
      ok: true,
      data: { deviceHash, revokedGrants: Number(result.changes || 0) },
      error: null,
    });
  };
  router.post('/admin/rewards/revoke', requireAdmin, rewardsRevokeHandler);
  router.post('/api/admin/rewards/revoke', requireAdmin, rewardsRevokeHandler);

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

      if (network !== 'monetag') {
        return res.status(400).json({
          ok: false,
          data: null,
          error: { code: 'invalid_network', message: 'network must be monetag.' },
        });
      }

      if (enabled === undefined && showRegularAds === undefined && !hasShowFn && !hasZoneId) {
        throw new AdPolicyValidationError(
          400,
          'invalid_ad_config',
          'At least one toggle field (enabled, showRegularAds, showFn, or zoneId) is required.'
        );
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

  return router;
}
