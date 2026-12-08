import { useState, useEffect } from 'react';
import { AdFreeState } from '../types';
import { getDeviceId, getStoredAdFreeState } from './codes';
import { detectClientVipState } from './mrsVip';
import {
  ENTITLEMENT_STORAGE_KEYS,
  cleanupExpiredOrRevokedRewardArtifacts,
  getRemainingTimestampSeconds,
  isSponsorOrTempRewardRecord,
  isTimestampExpired,
  parseTimestampMs,
} from './rewardEntitlement';
import {
  MONETAG_CANONICAL_ZONES,
  MONETAG_DEFAULT_CAPS,
  MONETAG_DEFAULT_POPUNDER_ZONE_ID,
  MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
  MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
  DynamicMonetagZone,
  buildMonetagZoneUrl,
  isSafeMonetagZoneUrl,
  resolveMonetagCoreZoneIds,
  resolveMonetagInterstitialConfig,
  sanitizeDynamicMonetagZones,
  sanitizeMonetagRewardedUrlStrict,
  sanitizeMonetagVerificationIdStrict,
  sanitizeMonetagZoneIdStrict,
  synchronizeMonetagRewardedConfig,
} from './monetagConfig';
export { getDeviceId, getStoredAdFreeState } from './codes';

export interface AdZoneConfig {
  id: string;
  url: string;
  network: 'Monetag Direct';
  zoneId: string;
  estimatedCpmUsd: number;
  label: string;
  subtitle: string;
  ctaText: string;
  badge: string;
  accentColor?: 'amber' | 'cyan' | 'emerald' | 'purple' | 'rose';
  imageUrl?: string;
  isMidnightOnly?: boolean;
  showAllTime?: boolean;
  category?: 'social' | 'adult' | 'sports' | 'vip' | 'cinema';
}

// Official Stored Partner Smartlink Zones (Sourced from centralized monetagConfig)
export const STORED_AD_ZONES: AdZoneConfig[] = MONETAG_CANONICAL_ZONES.map((z) => ({
  id: z.id,
  url: z.url,
  network: z.network,
  zoneId: z.zoneId,
  estimatedCpmUsd: z.estimatedCpmUsd,
  label: z.label,
  subtitle: z.subtitle,
  ctaText: z.ctaText,
  badge: z.badge,
  accentColor: z.accentColor,
  ...(z.imageUrl ? { imageUrl: z.imageUrl } : {}),
  showAllTime: z.showAllTime,
  isMidnightOnly: z.isMidnightOnly,
  category: z.category,
}));

export const MONETAG_DIRECT_LINKS: string[] = STORED_AD_ZONES.map(z => z.url);

export const BACKUP_AD_LINKS: string[] = STORED_AD_ZONES.slice(0, 2).map(z => z.url);

export const AD_LINKS: string[] = STORED_AD_ZONES.map(z => z.url);

export const MONETAG_TAG_ZONES = {
  directZone: {
    zoneId: MONETAG_DEFAULT_POPUNDER_ZONE_ID,
    domain: 'uplcm.com',
    url: buildMonetagZoneUrl(MONETAG_DEFAULT_POPUNDER_ZONE_ID),
    network: 'Monetag Direct',
    estimatedCpmUsd: 3.80,
    label: 'Monetag Direct Ad'
  }
};

export interface LocalAdStats {
  totalImpressions: number;
  totalClicks: number;
  estimatedRevenueUsd: number;
  byZone: Record<string, { impressions: number; clicks: number; revenueUsd: number; lastTriggered: string }>;
}

// Dedicated Storage Keys for Guaranteed Sequential Rotation
const AD_STATS_STORAGE_KEY = 'mrs_iptv_ad_revenue_stats_v2';
const AD_CYCLE_INDEX_KEY = 'mrs_ad_current_cycle_index_v6';
const AD_OPENED_HISTORY_KEY = 'mrs_ad_opened_history_v6';
const LAST_CLICKED_AD_URL_KEY = 'mrs_iptv_last_clicked_ad_url_v6';
const LAST_INTERSTITIAL_KEY = 'mrs_last_interstitial_shown_at';
const INTERSTITIAL_HIST_KEY = 'mrs_interstitial_daily_hist';
const LAST_AD_CLICK_KEY = 'mrs_last_ad_click_at';

// Minimum cooldown fallback between full-screen interstitial / popup modals (3 minutes)
const INTERSTITIAL_COOLDOWN_MS = MONETAG_DEFAULT_CAPS.interstitialCooldownMs;

// In-memory cache synced with localStorage
let memoryCycleIndex: number | null = null;
let memoryOpenedUrls: string[] | null = null;
let inFlightDynamicConfigFetch: Promise<any> | null = null;

function withSequenceMeta(zone: AdZoneConfig, _idx: number): AdZoneConfig {
  return { ...zone };
}

/**
 * Fetches latest Monetag zones, verification/interstitial/vignette IDs, and caps
 * dynamically from /api/ads/config and broadcasts mrs_ads_config_loaded.
 */
export async function fetchDynamicAdConfig(force: boolean = false): Promise<any> {
  if (typeof window === 'undefined') return null;
  const win = window as any;
  if (!force && win.__MRS_ADS_SERVER_CONFIG) {
    return win.__MRS_ADS_SERVER_CONFIG;
  }
  if (inFlightDynamicConfigFetch) {
    return inFlightDynamicConfigFetch;
  }
  const baseUrl = String(win.MRS_ADS_CONFIG?.apiBaseUrl || '').replace(/\/+$/, '');
  inFlightDynamicConfigFetch = fetch(`${baseUrl}/api/ads/config`, {
    method: 'GET',
    credentials: 'same-origin',
  })
    .then(async (res) => {
      if (!res.ok) return win.__MRS_ADS_SERVER_CONFIG || null;
      const json = await res.json();
      const data = json?.data || json;
      if (!data || typeof data !== 'object') return win.__MRS_ADS_SERVER_CONFIG || null;

      const prev = win.__MRS_ADS_SERVER_CONFIG || {};
      const nextServerCfg = {
        ...prev,
        ...data,
        formats: { ...(prev.formats || {}), ...(data.formats || {}) },
        monetag: {
          ...(prev.monetag || {}),
          ...(data.monetag || {}),
          caps: { ...(prev.monetag?.caps || {}), ...(data.monetag?.caps || {}) },
        },
        rewards: { ...(prev.rewards || {}), ...(data.rewards || {}) },
      };
      win.__MRS_ADS_SERVER_CONFIG = nextServerCfg;

      if (win.MRS_ADS_CONFIG?.monetag && nextServerCfg.monetag) {
        const m = nextServerCfg.monetag;
        if (Array.isArray(m.zones)) {
          const validZones = sanitizeDynamicMonetagZones(m.zones);
          m.zones = validZones;
          if (validZones.length > 0) {
            win.MRS_ADS_CONFIG.monetag.directZones = validZones;
          }
        }
        const coreZones = resolveMonetagCoreZoneIds(m, win.MRS_ADS_CONFIG.monetag, m.zones);
        m.verificationId = coreZones.verificationId;
        win.MRS_ADS_CONFIG.monetag.verificationId = coreZones.verificationId;
        if (win.MRS_ADS_CONFIG.publisherMeta) {
          win.MRS_ADS_CONFIG.publisherMeta.monetag = coreZones.verificationId;
        }
        if (typeof document !== 'undefined') {
          const meta = document.querySelector('meta[name="monetag"]');
          if (meta && meta.getAttribute('content') !== coreZones.verificationId) {
            meta.setAttribute('content', coreZones.verificationId);
          }
        }
        if (win.MRS_ADS_CONFIG.monetag.interstitial) {
          win.MRS_ADS_CONFIG.monetag.interstitial.zoneId = coreZones.interstitialZoneId;
          win.MRS_ADS_CONFIG.monetag.interstitial.url = coreZones.interstitialUrl;
        }
        if (win.MRS_ADS_CONFIG.monetag.vignette) {
          win.MRS_ADS_CONFIG.monetag.vignette.zoneId = coreZones.vignetteZoneId;
          win.MRS_ADS_CONFIG.monetag.vignette.url = coreZones.vignetteUrl;
        }
        if (win.MRS_ADS_CONFIG.monetag.popunder) {
          win.MRS_ADS_CONFIG.monetag.popunder.zoneId = coreZones.popunderZoneId;
          win.MRS_ADS_CONFIG.monetag.popunder.directZoneUrl = coreZones.popunderUrl;
        }

        const syncedRewarded = synchronizeMonetagRewardedConfig(m, win.MRS_ADS_CONFIG.monetag);
        m.rewardedEnabled = syncedRewarded.rewardedEnabled;
        m.rewardedShowFn = syncedRewarded.rewardedShowFn;
        m.rewardedZoneId = syncedRewarded.rewardedZoneId;
        m.rewardedUrl = syncedRewarded.rewardedUrl;
        if (win.MRS_ADS_CONFIG.monetag.rewarded) {
          if (
            Object.prototype.hasOwnProperty.call(m, 'rewardedEnabled') ||
            Object.prototype.hasOwnProperty.call(m.rewarded || {}, 'enabled')
          ) {
            win.MRS_ADS_CONFIG.monetag.rewarded.enabled = syncedRewarded.rewardedEnabled;
          }
          if (syncedRewarded.hasExplicitServerUrl) {
            win.MRS_ADS_CONFIG.monetag.rewarded.url = syncedRewarded.rewardedUrl;
            win.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl = syncedRewarded.rewardedUrl;
          } else {
            win.MRS_ADS_CONFIG.monetag.rewarded.url = sanitizeMonetagRewardedUrlStrict(
              win.MRS_ADS_CONFIG.monetag.rewarded.url
            );
            win.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl = sanitizeMonetagRewardedUrlStrict(
              win.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl
            );
          }
          if (syncedRewarded.hasExplicitServerZoneId) {
            win.MRS_ADS_CONFIG.monetag.rewarded.zoneId = syncedRewarded.rewardedZoneId;
          } else {
            win.MRS_ADS_CONFIG.monetag.rewarded.zoneId = sanitizeMonetagZoneIdStrict(
              win.MRS_ADS_CONFIG.monetag.rewarded.zoneId
            );
          }
          if (
            Object.prototype.hasOwnProperty.call(m, 'rewardedShowFn') ||
            Object.prototype.hasOwnProperty.call(m.rewarded || {}, 'showFn')
          ) {
            win.MRS_ADS_CONFIG.monetag.rewarded.showFn = syncedRewarded.rewardedShowFn;
          }
        }
        if (m.caps) {
          win.MRS_ADS_CONFIG.caps = { ...(win.MRS_ADS_CONFIG.caps || {}), ...m.caps };
        }
      }

      try {
        window.dispatchEvent(new CustomEvent('mrs_ads_config_loaded', { detail: nextServerCfg }));
      } catch {}
      return nextServerCfg;
    })
    .catch(() => win.__MRS_ADS_SERVER_CONFIG || null)
    .finally(() => {
      inFlightDynamicConfigFetch = null;
    });

  return inFlightDynamicConfigFetch;
}

/**
 * Resolves dynamically fetched Monetag zones validated for HTTPS Monetag origin,
 * merged with canonical metadata and falling back safely to STORED_AD_ZONES.
 */
export function getDynamicAdZones(): AdZoneConfig[] {
  if (typeof window === 'undefined') return STORED_AD_ZONES;
  const win = window as any;
  const rawList: DynamicMonetagZone[] =
    (Array.isArray(win.__MRS_ADS_SERVER_CONFIG?.monetag?.zones) && win.__MRS_ADS_SERVER_CONFIG.monetag.zones.length > 0
      ? win.__MRS_ADS_SERVER_CONFIG.monetag.zones
      : Array.isArray(win.MRS_ADS_CONFIG?.monetag?.directZones) && win.MRS_ADS_CONFIG.monetag.directZones.length > 0
        ? win.MRS_ADS_CONFIG.monetag.directZones
        : []);

  const cleanList = sanitizeDynamicMonetagZones(rawList);
  if (!cleanList.length) return STORED_AD_ZONES;

  const byZoneId = new Map<string, AdZoneConfig>(STORED_AD_ZONES.map((z) => [z.zoneId, z]));
  const resolved: AdZoneConfig[] = cleanList.map((item) => {
    const canonical = byZoneId.get(item.zoneId);
    if (canonical) {
      return {
        ...canonical,
        url: item.url,
        label: item.label || canonical.label,
      };
    }
    return {
      id: item.id || `uplcm-${item.zoneId}`,
      url: item.url,
      network: 'Monetag Direct',
      zoneId: item.zoneId,
      estimatedCpmUsd: 4.5,
      label: item.label || 'Monetag Direct Partner Line',
      subtitle: 'Official Monetag streaming line · Unlock 1 hour ad-free HD TV',
      ctaText: 'Unlock 1-Hour Free VIP',
      badge: item.format === 'interstitial' ? 'SPOTLIGHT' : 'PARTNER',
      accentColor: 'amber',
      isMidnightOnly: false,
      showAllTime: true,
      category: 'vip',
    };
  });
  return resolved.length > 0 ? resolved : STORED_AD_ZONES;
}

/**
 * Resolves the active Monetag interstitial zone from runtime/server configuration,
 * prioritizing configured interstitialZoneId / vignetteZoneId with strict URL validation.
 */
export function getInterstitialAdZone(): AdZoneConfig {
  const zones = getDynamicAdZones();
  if (typeof window === 'undefined') {
    return zones.find((z) => z.zoneId === MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID) || zones[0];
  }
  const win = window as any;
  const serverMonetag = win.__MRS_ADS_SERVER_CONFIG?.monetag || {};
  const staticMonetag = win.MRS_ADS_CONFIG?.monetag || {};
  const resolvedInterstitial = resolveMonetagInterstitialConfig(serverMonetag, staticMonetag, zones);

  const matched = zones.find((z) => z.zoneId === resolvedInterstitial.zoneId);
  if (matched) return withSequenceMeta(matched, 0);

  return {
    id: `uplcm-${resolvedInterstitial.zoneId}`,
    url: resolvedInterstitial.url,
    network: 'Monetag Direct',
    zoneId: resolvedInterstitial.zoneId,
    estimatedCpmUsd: 5.5,
    label: '24/7 Exclusive HD Cinema & Live Broadcasts',
    subtitle: 'Official Monetag spotlight · Tap to enjoy 1 hour ad-free streaming',
    ctaText: 'Visit Monetag Ad',
    badge: 'INTERSTITIAL',
    accentColor: 'rose',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'cinema',
  };
}

/**
 * Returns the current sequential index (0 to N-1).
 * Defaults strictly to 0 (the very 1st stored ad link).
 */
export function getCurrentAdIndex(): number {
  const zones = getDynamicAdZones();
  if (memoryCycleIndex !== null && memoryCycleIndex >= 0 && memoryCycleIndex < zones.length) {
    return memoryCycleIndex;
  }
  try {
    const raw = localStorage.getItem(AD_CYCLE_INDEX_KEY);
    const parsed = raw !== null ? parseInt(raw, 10) : 0;
    const safeIdx = Number.isInteger(parsed) && parsed >= 0 ? parsed % zones.length : 0;
    memoryCycleIndex = safeIdx;
    return safeIdx;
  } catch {
    memoryCycleIndex = 0;
    return 0;
  }
}

/**
 * Sets the sequential index strictly to a given position.
 */
export function setAdCycleIndex(idx: number): number {
  const zones = getDynamicAdZones();
  const safeIdx = ((idx % zones.length) + zones.length) % zones.length;
  memoryCycleIndex = safeIdx;
  try {
    localStorage.setItem(AD_CYCLE_INDEX_KEY, String(safeIdx));
  } catch {}
  notifyRotation();
  return safeIdx;
}

/**
 * Resets the cycle completely back to Index 0 (Link #1).
 */
export function resetAdCycle(): AdZoneConfig {
  memoryCycleIndex = 0;
  memoryOpenedUrls = [];
  try {
    localStorage.setItem(AD_CYCLE_INDEX_KEY, '0');
    localStorage.removeItem(AD_OPENED_HISTORY_KEY);
  } catch {}
  notifyRotation();
  return getCurrentAdZone();
}

/**
 * Returns the array of URLs opened during the current cycle.
 */
export function getOpenedAdHistory(): string[] {
  if (memoryOpenedUrls !== null) return memoryOpenedUrls;
  try {
    const raw = localStorage.getItem(AD_OPENED_HISTORY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        memoryOpenedUrls = parsed.filter((u): u is string => typeof u === 'string');
        return memoryOpenedUrls;
      }
    }
  } catch {}
  memoryOpenedUrls = [];
  return memoryOpenedUrls;
}

function recordOpenedUrl(url: string) {
  const zones = getDynamicAdZones();
  const history = getOpenedAdHistory();
  if (!history.includes(url)) {
    history.push(url);
  }
  if (history.length >= zones.length) {
    memoryOpenedUrls = [];
    try {
      localStorage.removeItem(AD_OPENED_HISTORY_KEY);
    } catch {}
  } else {
    memoryOpenedUrls = history;
    try {
      localStorage.setItem(AD_OPENED_HISTORY_KEY, JSON.stringify(history));
    } catch {}
  }
}

/**
 * Returns the exact current AdZoneConfig to be opened next (starts at #1).
 */
export function getCurrentAdZone(): AdZoneConfig {
  const zones = getDynamicAdZones();
  const idx = getCurrentAdIndex();
  return withSequenceMeta(zones[idx] || zones[0], idx);
}

/**
 * Returns any AdZoneConfig by its index.
 */
export function getAdZoneByIndex(idx: number): AdZoneConfig {
  const zones = getDynamicAdZones();
  const safeIdx = ((idx % zones.length) + zones.length) % zones.length;
  return withSequenceMeta(zones[safeIdx], safeIdx);
}

/**
 * Peeks at the next ad to open.
 */
export function peekNextAdToOpen(_excludeUrl?: string): AdZoneConfig {
  return getCurrentAdZone();
}

export function getNextAdZone(excludeUrl?: string): AdZoneConfig {
  return peekNextAdToOpen(excludeUrl);
}

export function getAllAdZones(): AdZoneConfig[] {
  return getDynamicAdZones().map((z, idx) => withSequenceMeta(z, idx));
}

export function isClientMidnightHour(): boolean {
  // Updated rule: Ads from stored links show 24/7 ALL THE TIME (no midnight-only cutoff)
  return true;
}

export function isClientDaytimeHour(): boolean {
  return true;
}

export const MONETAG_MIDNIGHT_VIGNETTE = {
  zoneId: MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
  url: buildMonetagZoneUrl(MONETAG_DEFAULT_VIGNETTE_ZONE_ID),
  links: STORED_AD_ZONES
};

/**
 * Returns an AdZone from dynamic Monetag links (24/7 All-Time rule).
 */
export function getRandomAdZone(_allowMidnight: boolean = true): AdZoneConfig {
  const zones = getDynamicAdZones();
  const randIdx = Math.floor(Math.random() * zones.length);
  return withSequenceMeta(zones[randIdx], randIdx);
}

export function peekAdZone(offset: number = 0): AdZoneConfig {
  const zones = getDynamicAdZones();
  const currentIdx = getCurrentAdIndex();
  const targetIdx = (currentIdx + offset) % zones.length;
  return getAdZoneByIndex(targetIdx);
}

/**
 * Dispatches an event across the app so all buttons, modals, and player overlays update simultaneously.
 */
function notifyRotation() {
  const currentZone = getCurrentAdZone();
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('mrs_ad_zone_rotated', {
          detail: {
            currentZone,
            nextZone: currentZone
          }
        })
      );
    }
  } catch {}
}

/**
 * Generates the direct backend ad redirect URL with optional specific zoneId, device ID, placement, and reward parameters.
 * When opened, the backend serves the requested stored link (or rotates 1 -> 10) and redirects seamlessly.
 */
export function getBackendAdRedirectUrl(placement: string = 'direct-button', zoneId?: string): string {
  const devId = typeof window !== 'undefined' ? getDeviceId() : '';
  let country = '';
  try {
    country = localStorage.getItem('shahintv_user_country_code') || '';
  } catch {}
  return `/api/ads/redirect?device=${encodeURIComponent(devId)}&placement=${encodeURIComponent(placement)}${zoneId ? `&zoneId=${encodeURIComponent(zoneId)}` : ''}${country ? `&country=${encodeURIComponent(country)}` : ''}`;
}

/**
 * CRITICAL EXECUTION: Opens the next ad link via the backend ad engine,
 * then strictly advances the sequence (1 through 10).
 */
export function confirmAndOpenCurrentAd(
  placement: string = 'general',
  anchorElement?: HTMLAnchorElement | null
): { openedZone: AdZoneConfig; nextZone: AdZoneConfig } {
  const zones = getDynamicAdZones();
  const currentIdx = getCurrentAdIndex();
  const confirmedZone = withSequenceMeta(zones[currentIdx] || zones[0], currentIdx);

  // Advance pointer strictly to next link (1 -> 2 -> ... -> N -> 1)
  const nextIdx = (currentIdx + 1) % zones.length;
  memoryCycleIndex = nextIdx;
  try {
    localStorage.setItem(AD_CYCLE_INDEX_KEY, String(nextIdx));
    localStorage.setItem(LAST_CLICKED_AD_URL_KEY, confirmedZone.url);
    localStorage.setItem(LAST_AD_CLICK_KEY, String(Date.now()));
  } catch {}

  recordOpenedUrl(confirmedZone.url);
  recordAdEvent('click', confirmedZone, placement);

  const redirectUrl = getBackendAdRedirectUrl(placement);

  // If an <a> tag was passed directly, update its href synchronously
  if (anchorElement && typeof anchorElement.href === 'string') {
    anchorElement.href = redirectUrl;
  }

  // Reliably launch the backend redirect URL in a new window / tab
  if (typeof window !== 'undefined') {
    try {
      const opened = window.open(redirectUrl, '_blank', 'noopener,noreferrer');
      if (!opened && typeof document !== 'undefined') {
        const fallbackAnchor = document.createElement('a');
        fallbackAnchor.href = redirectUrl;
        fallbackAnchor.target = '_blank';
        fallbackAnchor.rel = 'noopener noreferrer';
        fallbackAnchor.style.display = 'none';
        document.body.appendChild(fallbackAnchor);
        fallbackAnchor.click();
        setTimeout(() => fallbackAnchor.remove(), 250);
      }
    } catch (e) {
      console.warn('[AdSystem] Open error:', e);
    }
  }

  const nextZone = withSequenceMeta(zones[nextIdx] || zones[0], nextIdx);
  notifyRotation();

  return { openedZone: confirmedZone, nextZone };
}

// Backward compatible alias
export const confirmAndOpenNextAdZone = confirmAndOpenCurrentAd;

/**
 * Ad Confirmation / Action Request Interface.
 */
export interface AdConfirmationRequest {
  placement: string;
  customTitle?: string;
  sourceLabel?: string;
  rewardHours?: number;
  onConfirmed?: (openedZone: AdZoneConfig) => void;
  onCancel?: () => void;
}

/**
 * Triggers the ad action directly via backend redirect and awards VIP.
 * Fully autonomous backend operation — in the site, user just needs to click the button.
 */
export function triggerAdConfirmation(request: AdConfirmationRequest): void {
  const { openedZone } = confirmAndOpenCurrentAd(request.placement);
  if (request.onConfirmed) {
    request.onConfirmed(openedZone);
  }
}

export function getRandomAdLink(): string {
  return peekNextAdToOpen().url;
}

export const getRandomSponsorLink = getRandomAdLink;

/**
 * Checks if enough time has passed since the last full-screen ad modal and verifies
 * the daily interstitial cap from runtime Monetag caps config.
 */
export function canTriggerInterstitialAd(cooldownMs?: number): boolean {
  try {
    const currentVip = getStoredAdFreeState();
    if (currentVip.isActive || currentVip.isAdFree) return false;

    const clientVip = detectClientVipState();
    if (clientVip.isLocked || clientVip.isVip) return false;

    const serverCfg = typeof window !== 'undefined' ? (window as any).__MRS_ADS_SERVER_CONFIG : null;
    if (serverCfg?.formats && serverCfg.formats.interstitial === false) {
      return false;
    }
    const staticCfg = typeof window !== 'undefined' ? (window as any).MRS_ADS_CONFIG : null;
    const caps = serverCfg?.monetag?.caps || staticCfg?.caps || {};

    const maxPerDay =
      typeof caps.interstitialMaxPerDay === 'number'
        ? Math.max(0, caps.interstitialMaxPerDay)
        : MONETAG_DEFAULT_CAPS.interstitialMaxPerDay;
    if (maxPerDay === 0) return false;

    const today = new Date().toISOString().slice(0, 10);
    const histRaw = localStorage.getItem(INTERSTITIAL_HIST_KEY);
    if (histRaw) {
      const parsed = JSON.parse(histRaw);
      if (parsed && parsed.day === today && Number(parsed.count || 0) >= maxPerDay) {
        return false;
      }
    }

    const effectiveCooldownMs =
      typeof cooldownMs === 'number' && Number.isFinite(cooldownMs)
        ? Math.max(0, cooldownMs)
        : typeof caps.interstitialCooldownMs === 'number' && Number.isFinite(caps.interstitialCooldownMs)
          ? Math.max(15_000, caps.interstitialCooldownMs)
          : INTERSTITIAL_COOLDOWN_MS;

    const raw = localStorage.getItem(LAST_INTERSTITIAL_KEY);
    const lastShownMs = parseTimestampMs(raw);
    if (!Number.isFinite(lastShownMs) || lastShownMs <= 0) return true;
    return isTimestampExpired(lastShownMs + effectiveCooldownMs);
  } catch {
    return true;
  }
}

/**
 * Marks that an interstitial/modal ad was just displayed, starting the cooldown window
 * and incrementing today's interstitial cap counter.
 */
export function markInterstitialAdShown(): void {
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    localStorage.setItem(LAST_INTERSTITIAL_KEY, String(now));
    let count = 0;
    try {
      const raw = localStorage.getItem(INTERSTITIAL_HIST_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.day === today) count = Number(parsed.count || 0);
      }
    } catch {}
    localStorage.setItem(INTERSTITIAL_HIST_KEY, JSON.stringify({ day: today, count: count + 1, lastAt: now }));
  } catch {}
}

/**
 * Returns true if the user has clicked/engaged with any sponsor ad within the last 1 hour.
 */
export function hasUserViewedAdInLastHour(): boolean {
  try {
    const raw = localStorage.getItem(LAST_AD_CLICK_KEY);
    const lastClickMs = parseTimestampMs(raw);
    if (!Number.isFinite(lastClickMs) || lastClickMs <= 0) return false;
    return !isTimestampExpired(lastClickMs + 60 * 60 * 1000);
  } catch {
    return false;
  }
}

/**
 * Returns remaining VIP minutes if the user has an active temporary or permanent VIP pass.
 */
export function getRemainingVipMinutes(state?: AdFreeState): number {
  const target = state || getStoredAdFreeState();
  if (!target?.isActive || !target?.expiryDate) return 0;
  const remainingSeconds = getRemainingTimestampSeconds(target.expiryDate);
  return remainingSeconds > 0 ? Math.ceil(remainingSeconds / 60) : 0;
}

/**
 * Returns exact remaining VIP seconds in real time.
 */
export function getRemainingVipSeconds(state?: AdFreeState): number {
  const target = state || getStoredAdFreeState();
  if (!target?.isActive || !target?.expiryDate) return 0;
  return getRemainingTimestampSeconds(target.expiryDate);
}

/**
 * Formats remaining seconds into a crisp real-time countdown string (MM:SS or HH:MM:SS).
 */
export function formatRealtimeVipCountdown(totalSeconds: number): string {
  if (totalSeconds <= 0) return '00:00';
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Real-time 1-second precision hook for 1-Hour Free VIP Activation & VIP Passes.
 * Ticks every 1000ms using real wall-clock timestamps and auto-expires immediately at 00:00.
 */
export function useRealtimeVipCountdown(adFreeState?: AdFreeState) {
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() =>
    getRemainingVipSeconds(adFreeState)
  );

  useEffect(() => {
    const updateClock = () => {
      const target = adFreeState || getStoredAdFreeState();
      if (!target?.isActive || !target?.expiryDate) {
        setRemainingSeconds(0);
        return;
      }
      const remaining = getRemainingTimestampSeconds(target.expiryDate);
      if (remaining <= 0) {
        setRemainingSeconds(0);
        try {
          cleanupExpiredOrRevokedRewardArtifacts({
            markFirstTime1hExpiryTip: true,
            clearCooldown: false,
            closeModal: true,
          });
          const expiredState: AdFreeState = {
            isActive: false,
            isAdFree: false,
            code: '',
            deviceId: getDeviceId(),
            activatedAt: '',
            expiryDate: '',
            durationMonths: 1,
          };
          window.dispatchEvent(new CustomEvent('shahintv_adfree_updated', { detail: expiredState }));
        } catch {}
      } else {
        setRemainingSeconds(remaining);
      }
    };

    updateClock();
    const timerId = setInterval(updateClock, 1000);
    window.addEventListener('shahintv_adfree_updated', updateClock);
    return () => {
      clearInterval(timerId);
      window.removeEventListener('shahintv_adfree_updated', updateClock);
    };
  }, [adFreeState?.isActive, adFreeState?.expiryDate, adFreeState?.code]);

  let cachedPlan: string | undefined;
  let cachedKind: string | undefined;
  try {
    const raw = typeof window !== 'undefined' ? localStorage.getItem(ENTITLEMENT_STORAGE_KEYS.entitlement) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      cachedPlan = parsed?.plan;
      cachedKind = parsed?.kind;
    }
  } catch {}

  const isRewardedHourPass =
    Boolean(adFreeState?.isActive) &&
    (isSponsorOrTempRewardRecord({
      code: adFreeState?.code,
      plan: cachedPlan,
      kind: cachedKind,
    }) ||
      remainingSeconds <= 4 * 3600);

  const progressPercent = isRewardedHourPass
    ? Math.min(100, Math.max(0, (remainingSeconds / 3600) * 100))
    : 100;

  const formattedCountdown = formatRealtimeVipCountdown(remainingSeconds);
  const isActive = remainingSeconds > 0 && Boolean(adFreeState?.isActive || adFreeState?.isAdFree);
  const remainingMinutes = Math.max(0, Math.ceil(remainingSeconds / 60));
  const rewardCountdownLabel = `VIP free: ${Math.max(1, remainingMinutes)} min left`;

  return {
    remainingSeconds,
    remainingMinutes,
    formattedCountdown,
    formattedClock: formattedCountdown,
    isRewardedHourPass,
    isTemporary: isRewardedHourPass,
    shortBadgeText: isActive
      ? (isRewardedHourPass ? rewardCountdownLabel : 'VIP Active')
      : 'Get VIP Pass',
    progressPercent,
    isActive,
  };
}

/**
 * Records an Ad Impression or Click ONLY in Free Mode (never when state === 'vip' or 'pending').
 */
export function recordAdEvent(
  eventType: 'impression' | 'click',
  zone: AdZoneConfig,
  placement: string = 'general'
): LocalAdStats {
  const stats = getLocalAdStats();
  if (typeof window !== 'undefined') {
    const clientVip = detectClientVipState();
    if (clientVip.isLocked || clientVip.isVip) {
      return stats;
    }
  }
  const nowIso = new Date().toISOString();

  if (!stats.byZone[zone.id]) {
    stats.byZone[zone.id] = {
      impressions: 0,
      clicks: 0,
      revenueUsd: 0,
      lastTriggered: nowIso
    };
  }

  const impressionValue = (zone.estimatedCpmUsd / 1000) * 0.25;
  const clickValue = (zone.estimatedCpmUsd / 1000) * 4.5;

  if (eventType === 'impression') {
    stats.totalImpressions += 1;
    stats.byZone[zone.id].impressions += 1;
    stats.estimatedRevenueUsd = Number((stats.estimatedRevenueUsd + impressionValue).toFixed(5));
    stats.byZone[zone.id].revenueUsd = Number((stats.byZone[zone.id].revenueUsd + impressionValue).toFixed(5));
  } else {
    stats.totalClicks += 1;
    stats.byZone[zone.id].clicks += 1;
    stats.estimatedRevenueUsd = Number((stats.estimatedRevenueUsd + clickValue).toFixed(5));
    stats.byZone[zone.id].revenueUsd = Number((stats.byZone[zone.id].revenueUsd + clickValue).toFixed(5));
    try {
      localStorage.setItem(LAST_AD_CLICK_KEY, String(Date.now()));
    } catch {}
  }

  stats.byZone[zone.id].lastTriggered = nowIso;

  try {
    localStorage.setItem(AD_STATS_STORAGE_KEY, JSON.stringify(stats));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mrs_ad_stats_updated', { detail: stats }));
      (window as any).MRS_ADS_TRACK_EVENT?.({
        eventType: eventType === 'click' ? 'click' : 'view',
        format: 'banner',
        placement,
        offerId: zone.zoneId,
        network: zone.network,
      });
    }
  } catch {}

  return stats;
}

export function getLocalAdStats(): LocalAdStats {
  try {
    const raw = localStorage.getItem(AD_STATS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.totalImpressions === 'number') {
        return parsed;
      }
    }
  } catch {}
  return {
    totalImpressions: 0,
    totalClicks: 0,
    estimatedRevenueUsd: 0,
    byZone: {}
  };
}

/**
 * Triggers a confirmed sequential anchor navigation to the next un-opened Smartlink URL in a new tab.
 */
export function openSponsorLink(customUrl?: string, placement: string = 'manual-sponsor'): string {
  if (typeof window !== 'undefined') {
    const clientVip = detectClientVipState();
    if (clientVip.isLocked || clientVip.isVip) {
      return '';
    }
  }
  const { openedZone } = confirmAndOpenNextAdZone(placement);
  const targetUrl = customUrl && isSafeMonetagZoneUrl(customUrl) ? customUrl.trim() : openedZone.url;

  if (typeof document !== 'undefined') {
    try {
      const anchor = document.createElement('a');
      anchor.href = targetUrl;
      anchor.target = '_blank';
      anchor.rel = 'nofollow noopener noreferrer';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      setTimeout(() => {
        if (anchor.parentNode) anchor.parentNode.removeChild(anchor);
      }, 200);
    } catch (e) {
      console.warn('[AdSystem] Anchor navigation fallback:', e);
    }
  }
  return targetUrl;
}

/**
 * Deprecated: VIP rewards are strictly server-controlled via window.MRS_REWARD_ADS.startAndWatch().
 * Clicking banners or sponsor links never grants VIP access.
 */
export function grantRewardedAdFreeTime(_hours: number = 1): AdFreeState {
  return getStoredAdFreeState();
}

export function openRewardedSponsorLink(_hours: number = 1): { url: string; state: AdFreeState } {
  const url = openSponsorLink(undefined, 'sponsor-link');
  return { url, state: getStoredAdFreeState() };
}

export interface ResolvedAdExclusions {
  views: string[];
  pages: string[];
  hashes: string[];
  queryParams: string[];
  selectors: string[];
  modalOpen: boolean;
  playerActive: boolean;
}

function normalizeAdExclusionList(raw: unknown, preserveCase = false): string[] {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(',');
  } else {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list) {
    let token = String(entry ?? '').trim();
    if (!preserveCase) token = token.toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function matchesExclusionWildcard(target: string, pattern: string): boolean {
  if (!pattern) return false;
  const parts = pattern.split('*');
  if (parts.length === 1) return target === pattern;
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === 0 && part !== '') {
      if (!target.startsWith(part)) return false;
      pos = part.length;
      continue;
    }
    if (i === parts.length - 1 && part !== '') {
      const idxEnd = target.lastIndexOf(part);
      return idxEnd !== -1 && idxEnd >= pos && idxEnd + part.length === target.length;
    }
    if (part !== '') {
      const found = target.indexOf(part, pos);
      if (found === -1) return false;
      pos = found + part.length;
    }
  }
  return true;
}

function normalizeExclusionPathname(rawPath: string): string {
  let p = String(rawPath || '/').toLowerCase().trim();
  const qIdx = p.indexOf('?');
  if (qIdx !== -1) p = p.slice(0, qIdx);
  const hIdx = p.indexOf('#');
  if (hIdx !== -1) p = p.slice(0, hIdx);
  if (!p) return '/';
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1 && p.endsWith('/')) {
    p = p.replace(/\/+$/, '') || '/';
  }
  return p;
}

function matchesExclusionPageRule(pathname: string, pattern: string): boolean {
  const normPath = normalizeExclusionPathname(pathname);
  const normPattern = String(pattern || '').toLowerCase().trim();
  if (!normPattern) return false;

  if (normPattern.includes('*')) {
    const wildPat = normPattern.startsWith('/') ? normPattern : `*${normPattern}*`;
    return matchesExclusionWildcard(normPath, wildPat);
  }

  if (normPattern.startsWith('/')) {
    const cleanPat = normPattern.length > 1 ? normPattern.replace(/\/+$/, '') : '/';
    if (cleanPat === '/') return normPath === '/';
    if (normPath === cleanPat) return true;
    if (normPath.startsWith(cleanPat + '/')) return true;
    if (normPath.includes('/' + cleanPat.slice(1) + '/')) return true;
    if (normPath.length > cleanPat.length && normPath.endsWith(cleanPat)) return true;
    return false;
  }

  return normPath.includes(normPattern);
}

function matchesExclusionViewRule(attrView: string, hash: string, pattern: string): boolean {
  const normAttr = String(attrView || '').toLowerCase().trim();
  const normHash = String(hash || '').toLowerCase().trim();
  const hashClean = normHash.replace(/^#\/?/, '');
  const hashBase = hashClean.split('?')[0];
  const normPattern = String(pattern || '').toLowerCase().trim();
  if (!normPattern) return false;

  if (normPattern.includes('*')) {
    return (
      Boolean(normAttr && matchesExclusionWildcard(normAttr, normPattern)) ||
      Boolean(hashBase && matchesExclusionWildcard(hashBase, normPattern))
    );
  }

  if (normAttr) {
    if (
      normAttr === normPattern ||
      normAttr.startsWith(normPattern + ':') ||
      normAttr.startsWith(normPattern + '/')
    ) {
      return true;
    }
  }

  if (hashClean) {
    if (
      hashBase === normPattern ||
      hashBase.startsWith(normPattern + '/') ||
      hashBase.startsWith(normPattern + ':') ||
      hashBase.includes('/' + normPattern + '/') ||
      hashBase.endsWith('/' + normPattern)
    ) {
      return true;
    }
  }

  return false;
}

function matchesExclusionHashRule(hash: string, pattern: string): boolean {
  const normHash = String(hash || '').toLowerCase().trim();
  if (!normHash) return false;
  const hashClean = normHash.replace(/^#\/?/, '');
  const hashBase = hashClean.split('?')[0];
  const normPattern = String(pattern || '').toLowerCase().trim().replace(/^#\/?/, '');
  if (!normPattern) return false;

  if (normPattern.includes('*')) {
    return matchesExclusionWildcard(hashClean, normPattern) || matchesExclusionWildcard(hashBase, normPattern);
  }
  return (
    hashBase === normPattern ||
    hashClean === normPattern ||
    hashClean.startsWith(normPattern + '/') ||
    hashClean.startsWith(normPattern + '?')
  );
}

function matchesExclusionQueryParamRule(search: string, pattern: string): boolean {
  const normSearch = String(search || '').trim();
  const normPattern = String(pattern || '').toLowerCase().trim();
  if (!normSearch || !normPattern) return false;

  const eqIdx = normPattern.indexOf('=');
  const expectedKey = eqIdx === -1 ? normPattern : normPattern.slice(0, eqIdx).trim();
  const expectedVal = eqIdx === -1 ? null : normPattern.slice(eqIdx + 1).trim();
  if (!expectedKey) return false;

  const pairs = normSearch.replace(/^\?/, '').split('&');
  for (const pair of pairs) {
    if (!pair) continue;
    const parts = pair.split('=');
    let k = parts[0];
    let v = parts.length > 1 ? parts.slice(1).join('=') : '';
    try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch {}
    try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch {}
    const normK = String(k || '').toLowerCase().trim();
    const normV = String(v || '').toLowerCase().trim();
    if (normK !== expectedKey) continue;
    if (expectedVal === null) return true;
    if (expectedVal.includes('*')) {
      if (matchesExclusionWildcard(normV, expectedVal)) return true;
    } else if (normV === expectedVal) {
      return true;
    }
  }
  return false;
}

export function getAdExclusionsConfig(): ResolvedAdExclusions {
  if (typeof window === 'undefined') {
    return {
      views: [],
      pages: [],
      hashes: [],
      queryParams: [],
      selectors: [],
      modalOpen: true,
      playerActive: true,
    };
  }
  const win = window as any;
  const cfg = win.MRS_ADS_CONFIG && typeof win.MRS_ADS_CONFIG === 'object' ? win.MRS_ADS_CONFIG : {};
  const ex =
    cfg.exclusions && typeof cfg.exclusions === 'object' && !Array.isArray(cfg.exclusions)
      ? cfg.exclusions
      : {};

  const rawViews =
    Array.isArray(ex.views) || typeof ex.views === 'string'
      ? ex.views
      : Array.isArray(cfg.excludedViews) || typeof cfg.excludedViews === 'string'
        ? cfg.excludedViews
        : [];

  const rawPages =
    Array.isArray(ex.pages) || typeof ex.pages === 'string'
      ? ex.pages
      : Array.isArray(ex.paths) || typeof ex.paths === 'string'
        ? ex.paths
        : Array.isArray(cfg.excludedPages) || typeof cfg.excludedPages === 'string'
          ? cfg.excludedPages
          : Array.isArray(cfg.excludedPaths) || typeof cfg.excludedPaths === 'string'
            ? cfg.excludedPaths
            : [];

  const rawHashes =
    Array.isArray(ex.hashes) || typeof ex.hashes === 'string'
      ? ex.hashes
      : Array.isArray(cfg.excludedHashes) || typeof cfg.excludedHashes === 'string'
        ? cfg.excludedHashes
        : [];

  const rawQueryParams =
    Array.isArray(ex.queryParams) || typeof ex.queryParams === 'string'
      ? ex.queryParams
      : Array.isArray(cfg.excludedQueryParams) || typeof cfg.excludedQueryParams === 'string'
        ? cfg.excludedQueryParams
        : [];

  const rawSelectors =
    Array.isArray(ex.selectors) || typeof ex.selectors === 'string'
      ? ex.selectors
      : Array.isArray(cfg.excludedSelectors) || typeof cfg.excludedSelectors === 'string'
        ? cfg.excludedSelectors
        : [];

  const modalOpen =
    typeof ex.modalOpen === 'boolean'
      ? ex.modalOpen
      : typeof cfg.excludeWhenModalOpen === 'boolean'
        ? cfg.excludeWhenModalOpen
        : true;

  const playerActive =
    typeof ex.playerActive === 'boolean'
      ? ex.playerActive
      : typeof cfg.excludeWhenPlayerActive === 'boolean'
        ? cfg.excludeWhenPlayerActive
        : true;

  return {
    views: normalizeAdExclusionList(rawViews, false),
    pages: normalizeAdExclusionList(rawPages, false),
    hashes: normalizeAdExclusionList(rawHashes, false),
    queryParams: normalizeAdExclusionList(rawQueryParams, false),
    selectors: normalizeAdExclusionList(rawSelectors, true),
    modalOpen,
    playerActive,
  };
}

export function isAdExcludedContext(overrideContext?: {
  view?: string;
  path?: string;
  hash?: string;
  search?: string;
}): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  try {
    const win = window as any;
    if (!overrideContext && typeof win.MRS_ADS_IS_EXCLUDED === 'function') {
      return Boolean(win.MRS_ADS_IS_EXCLUDED());
    }
    const ctx = overrideContext || {};
    const path = ctx.path !== undefined ? String(ctx.path) : window.location?.pathname || '/';
    const hash = ctx.hash !== undefined ? String(ctx.hash) : window.location?.hash || '';
    const search = ctx.search !== undefined ? String(ctx.search) : window.location?.search || '';
    const attrView =
      ctx.view !== undefined
        ? String(ctx.view)
        : document.documentElement?.getAttribute('data-mrs-view') || '';

    const exCfg = getAdExclusionsConfig();

    for (const viewRule of exCfg.views) {
      if (matchesExclusionViewRule(attrView, hash, viewRule)) return true;
    }
    for (const pageRule of exCfg.pages) {
      if (matchesExclusionPageRule(path, pageRule)) return true;
    }
    for (const hashRule of exCfg.hashes) {
      if (matchesExclusionHashRule(hash, hashRule)) return true;
    }
    for (const qpRule of exCfg.queryParams) {
      if (matchesExclusionQueryParamRule(search, qpRule)) return true;
    }
    if (exCfg.selectors.length > 0 && typeof document.querySelector === 'function') {
      for (const selector of exCfg.selectors) {
        try {
          if (document.querySelector(selector)) return true;
        } catch {}
      }
    }
    if (exCfg.modalOpen && document.documentElement?.getAttribute('data-mrs-modal-open') === '1') {
      return true;
    }
  } catch {}
  return false;
}


