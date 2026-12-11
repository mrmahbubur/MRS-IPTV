import { useState, useEffect, useCallback } from 'react';
import {
  ClientVipStateDetails,
  detectClientVipState,
  getCachedEntitlement,
  isClientVipActive,
} from './mrsVip';
import { getStoredAdFreeState } from './codes';
import { isDailyPassExpired, isSponsorOrTempRewardRecord } from './rewardEntitlement';
export { detectClientVipState, isClientVipActive };
export type { ClientVipStateDetails };
import {
  MONETAG_DEFAULT_VERIFICATION_ID,
  MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
  MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
  MONETAG_DEFAULT_POPUNDER_ZONE_ID,
  MONETAG_DEFAULT_CAPS,
  MONETAG_CAP_BOUNDS,
  DynamicMonetagZone,
  MonetagRuntimeCaps,
  buildMonetagZoneUrl,
  resolveMonetagCoreZoneIds,
  sanitizeDynamicMonetagZones,
  synchronizeMonetagRewardedConfig,
} from './monetagConfig';
import {
  fetchDynamicAdConfig,
  getAdExclusionsConfig,
  type ResolvedAdExclusions,
} from './adSystem';

export type AdGateState = 'pending' | 'vip' | 'free';
export type UserAdTier = 'pending' | 'vip' | 'reward' | 'daily' | 'none';

export interface NetworkGateConfig {
  verificationId?: string;
  vignetteZoneId?: string;
  interstitialZoneId?: string;
  interstitial?: { zoneId: string; url: string };
  popunderZoneId?: string;
  zones?: DynamicMonetagZone[];
  showRegularAds: boolean;
  rewardedEnabled: boolean;
  rewardedShowFn?: string | null;
  rewardedZoneId?: string | null;
  rewardedUrl?: string | null;
  caps?: MonetagRuntimeCaps;
}

export interface DailyAdPolicy {
  requiredAdsPerDay: number;
  effectiveRequiredAdsPerDay?: number;
  peakMatchWindowActive?: boolean;
  dropOffAutoGuardActive?: boolean;
  autoSnappedToOneAd?: boolean;
  optimizerReason?: string | null;
  peakMatchAutoOneAd?: boolean;
  autoDropOffProtect?: boolean;
  dayTimezone: string;
  dayStartHour: number;
  minWatchMs: number;
  preloadTimeoutMs: number;
  secondAdMinViewMinutes: number;
  adFailureMode: 'allowOnce' | 'requireVip';
}

export interface RewardsGateConfig {
  durationMinutes: number;
  minWatchMs: number;
  cooldownMinutes: number;
  maxPerDevicePerDay: number;
  unlocksVipChannels: boolean;
  countsTowardDailyPass: boolean;
  anyRewardedAvailable: boolean;
}

export interface AdFormatConfig {
  formats: {
    banner: boolean;
    sticky: boolean;
    popunder: boolean;
    interstitial: boolean;
    push: boolean;
  };
  testMode: boolean;
  daily: DailyAdPolicy;
  monetag: NetworkGateConfig;
  rewards: RewardsGateConfig;
  exclusions: ResolvedAdExclusions;
}

const DEFAULT_AD_CONFIG: AdFormatConfig = {
  formats: {
    banner: true,
    sticky: true,
    popunder: false,
    interstitial: true,
    push: false,
  },
  testMode: false,
  daily: {
    requiredAdsPerDay: 1,
    effectiveRequiredAdsPerDay: 1,
    peakMatchWindowActive: false,
    dropOffAutoGuardActive: false,
    autoSnappedToOneAd: false,
    optimizerReason: null,
    peakMatchAutoOneAd: false,
    autoDropOffProtect: true,
    dayTimezone: 'Asia/Dhaka',
    dayStartHour: 4,
    minWatchMs: 10000,
    preloadTimeoutMs: 4000,
    secondAdMinViewMinutes: 30,
    adFailureMode: 'allowOnce',
  },
  monetag: {
    verificationId: MONETAG_DEFAULT_VERIFICATION_ID,
    vignetteZoneId: MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
    interstitialZoneId: MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
    interstitial: {
      zoneId: MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
      url: buildMonetagZoneUrl(MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID),
    },
    popunderZoneId: MONETAG_DEFAULT_POPUNDER_ZONE_ID,
    showRegularAds: true,
    rewardedEnabled: false,
    rewardedShowFn: null,
    rewardedZoneId: null,
    rewardedUrl: null,
    caps: MONETAG_DEFAULT_CAPS,
  },
  rewards: {
    durationMinutes: 60,
    minWatchMs: 15000,
    cooldownMinutes: 180,
    maxPerDevicePerDay: 3,
    unlocksVipChannels: true,
    countsTowardDailyPass: true,
    anyRewardedAvailable: false,
  },
  exclusions: {
    views: [],
    pages: [],
    hashes: [],
    queryParams: [],
    selectors: [],
    modalOpen: true,
    playerActive: true,
  },
};

const EXPIRED_NOTICE_KEY = 'mrs_ads_expired_notice';
const REWARD_EXPIRED_PENDING_KEY = 'mrs_reward_expired_notice_pending';

function clampRuntimeInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function getAdGateState(): AdGateState {
  return detectClientVipState().state;
}

export function resolveClientUserTier(): UserAdTier {
  if (typeof window === 'undefined') return 'pending';
  const gateState = getAdGateState();
  if (gateState === 'pending') return 'pending';
  if (gateState === 'vip') {
    try {
      const cached = getCachedEntitlement();
      const adFree = getStoredAdFreeState();
      if (
        isSponsorOrTempRewardRecord({
          code: adFree?.code,
          plan: cached?.plan,
          kind: (cached as any)?.kind,
        })
      ) {
        return 'reward';
      }
    } catch {}
    return 'vip';
  }
  try {
    const rawDaily = window.localStorage.getItem('mrs_daily_pass');
    if (rawDaily) {
      const parsed = JSON.parse(rawDaily);
      if (parsed && typeof parsed === 'object' && parsed.passToken && !isDailyPassExpired(parsed)) {
        return 'daily';
      }
    }
  } catch {}
  return 'none';
}

export function getAdRuntimeConfig(): AdFormatConfig {
  if (typeof window === 'undefined') return DEFAULT_AD_CONFIG;
  const serverCfg = (window as any).__MRS_ADS_SERVER_CONFIG || {};
  const staticCfg = (window as any).MRS_ADS_CONFIG || {};

  // Live Run Mode enforced: testMode is permanently false across client & server
  const testMode = false;

  const monetagShowRegular = Boolean(
    typeof serverCfg.monetag?.showRegularAds === 'boolean'
      ? serverCfg.monetag.showRegularAds
      : staticCfg.monetag?.showRegularAds
  );

  const syncedRewarded = synchronizeMonetagRewardedConfig(serverCfg.monetag, staticCfg.monetag);
  const sanitizedServerZones = Array.isArray(serverCfg.monetag?.zones)
    ? sanitizeDynamicMonetagZones(serverCfg.monetag.zones)
    : undefined;
  const sanitizedStaticZones =
    !sanitizedServerZones && Array.isArray(staticCfg.monetag?.directZones)
      ? sanitizeDynamicMonetagZones(staticCfg.monetag.directZones)
      : undefined;
  const effectiveZones = sanitizedServerZones ?? sanitizedStaticZones;

  const coreZones = resolveMonetagCoreZoneIds(serverCfg.monetag, staticCfg.monetag, effectiveZones);

  const rawCaps = {
    ...MONETAG_DEFAULT_CAPS,
    ...(staticCfg.caps || {}),
    ...(serverCfg.monetag?.caps || {}),
  };

  const caps: MonetagRuntimeCaps = {
    popunderCooldownMs: clampRuntimeInt(
      rawCaps.popunderCooldownMs,
      MONETAG_CAP_BOUNDS.popunderCooldownMinutes.min * 60_000,
      MONETAG_CAP_BOUNDS.popunderCooldownMinutes.max * 60_000,
      MONETAG_DEFAULT_CAPS.popunderCooldownMs
    ),
    popunderMaxPerDay: clampRuntimeInt(
      rawCaps.popunderMaxPerDay,
      MONETAG_CAP_BOUNDS.popunderMaxPerDay.min,
      MONETAG_CAP_BOUNDS.popunderMaxPerDay.max,
      MONETAG_DEFAULT_CAPS.popunderMaxPerDay
    ),
    interstitialCooldownMs: clampRuntimeInt(
      rawCaps.interstitialCooldownMs,
      MONETAG_CAP_BOUNDS.interstitialCooldownSeconds.min * 1000,
      MONETAG_CAP_BOUNDS.interstitialCooldownSeconds.max * 1000,
      MONETAG_DEFAULT_CAPS.interstitialCooldownMs
    ),
    interstitialMaxPerDay: clampRuntimeInt(
      rawCaps.interstitialMaxPerDay,
      MONETAG_CAP_BOUNDS.interstitialMaxPerDay.min,
      MONETAG_CAP_BOUNDS.interstitialMaxPerDay.max,
      MONETAG_DEFAULT_CAPS.interstitialMaxPerDay
    ),
    pushDelayMs: clampRuntimeInt(
      rawCaps.pushDelayMs,
      MONETAG_CAP_BOUNDS.pushDelaySeconds.min * 1000,
      MONETAG_CAP_BOUNDS.pushDelaySeconds.max * 1000,
      MONETAG_DEFAULT_CAPS.pushDelayMs
    ),
    pushMinVisits: clampRuntimeInt(
      rawCaps.pushMinVisits,
      MONETAG_CAP_BOUNDS.pushMinVisits.min,
      MONETAG_CAP_BOUNDS.pushMinVisits.max,
      MONETAG_DEFAULT_CAPS.pushMinVisits
    ),
    pushDeclineDays: clampRuntimeInt(
      rawCaps.pushDeclineDays,
      MONETAG_CAP_BOUNDS.pushDeclineDays.min,
      MONETAG_CAP_BOUNDS.pushDeclineDays.max,
      MONETAG_DEFAULT_CAPS.pushDeclineDays
    ),
    emptySlotCollapseMs: clampRuntimeInt(
      rawCaps.emptySlotCollapseMs,
      MONETAG_CAP_BOUNDS.emptySlotCollapseMs.min,
      MONETAG_CAP_BOUNDS.emptySlotCollapseMs.max,
      MONETAG_DEFAULT_CAPS.emptySlotCollapseMs
    ),
  };

  return {
    formats: {
      banner: typeof serverCfg.formats?.banner === 'boolean' ? serverCfg.formats.banner : DEFAULT_AD_CONFIG.formats.banner,
      sticky: typeof serverCfg.formats?.sticky === 'boolean' ? serverCfg.formats.sticky : DEFAULT_AD_CONFIG.formats.sticky,
      popunder: typeof serverCfg.formats?.popunder === 'boolean' ? serverCfg.formats.popunder : DEFAULT_AD_CONFIG.formats.popunder,
      interstitial: typeof serverCfg.formats?.interstitial === 'boolean' ? serverCfg.formats.interstitial : DEFAULT_AD_CONFIG.formats.interstitial,
      push: typeof serverCfg.formats?.push === 'boolean' ? serverCfg.formats.push : DEFAULT_AD_CONFIG.formats.push,
    },
    testMode,
    daily: {
      requiredAdsPerDay: clampRuntimeInt(
        serverCfg.daily?.effectiveRequiredAdsPerDay ??
          serverCfg.daily?.requiredAdsPerDay ??
          staticCfg.daily?.requiredAdsPerDay,
        1,
        2,
        DEFAULT_AD_CONFIG.daily.requiredAdsPerDay
      ),
      effectiveRequiredAdsPerDay: clampRuntimeInt(
        serverCfg.daily?.effectiveRequiredAdsPerDay ??
          serverCfg.daily?.requiredAdsPerDay ??
          staticCfg.daily?.requiredAdsPerDay,
        1,
        2,
        DEFAULT_AD_CONFIG.daily.requiredAdsPerDay
      ),
      peakMatchWindowActive: Boolean(serverCfg.daily?.peakMatchWindowActive),
      dropOffAutoGuardActive: Boolean(serverCfg.daily?.dropOffAutoGuardActive),
      autoSnappedToOneAd: Boolean(serverCfg.daily?.autoSnappedToOneAd),
      optimizerReason:
        typeof serverCfg.daily?.optimizerReason === 'string' ? serverCfg.daily.optimizerReason : null,
      peakMatchAutoOneAd:
        typeof serverCfg.daily?.peakMatchAutoOneAd === 'boolean'
          ? serverCfg.daily.peakMatchAutoOneAd
          : Boolean(staticCfg.daily?.peakMatchAutoOneAd),
      autoDropOffProtect:
        typeof serverCfg.daily?.autoDropOffProtect === 'boolean'
          ? serverCfg.daily.autoDropOffProtect
          : typeof staticCfg.daily?.autoDropOffProtect === 'boolean'
            ? staticCfg.daily.autoDropOffProtect
            : true,
      dayTimezone: 'Asia/Dhaka',
      dayStartHour: clampRuntimeInt(
        serverCfg.daily?.dayStartHour ?? staticCfg.daily?.dayStartHour,
        0,
        23,
        DEFAULT_AD_CONFIG.daily.dayStartHour
      ),
      minWatchMs: clampRuntimeInt(
        serverCfg.daily?.minWatchMs ?? staticCfg.daily?.minWatchMs,
        1000,
        120000,
        DEFAULT_AD_CONFIG.daily.minWatchMs
      ),
      preloadTimeoutMs: clampRuntimeInt(
        serverCfg.daily?.preloadTimeoutMs ?? staticCfg.daily?.preloadTimeoutMs,
        1000,
        15000,
        DEFAULT_AD_CONFIG.daily.preloadTimeoutMs
      ),
      secondAdMinViewMinutes: clampRuntimeInt(
        serverCfg.daily?.secondAdMinViewMinutes ?? staticCfg.daily?.secondAdMinViewMinutes,
        1,
        720,
        DEFAULT_AD_CONFIG.daily.secondAdMinViewMinutes
      ),
      adFailureMode:
        (serverCfg.daily?.adFailureMode || staticCfg.daily?.adFailureMode) === 'requireVip'
          ? 'requireVip'
          : 'allowOnce',
    },
    monetag: {
      verificationId: coreZones.verificationId,
      vignetteZoneId: coreZones.vignetteZoneId,
      interstitialZoneId: coreZones.interstitialZoneId,
      interstitial: coreZones.interstitial,
      popunderZoneId: coreZones.popunderZoneId,
      zones: effectiveZones,
      showRegularAds: monetagShowRegular,
      rewardedEnabled: syncedRewarded.rewardedEnabled,
      rewardedShowFn: syncedRewarded.rewardedShowFn,
      rewardedZoneId: syncedRewarded.rewardedZoneId,
      rewardedUrl: syncedRewarded.rewardedUrl,
      caps,
    },
    rewards: {
      durationMinutes: clampRuntimeInt(serverCfg.rewards?.durationMinutes ?? staticCfg.rewards?.durationMinutes, 1, 1440, 60),
      minWatchMs: clampRuntimeInt(serverCfg.rewards?.minWatchMs ?? staticCfg.rewards?.minWatchMs, 1000, 300000, 15000),
      cooldownMinutes: clampRuntimeInt(serverCfg.rewards?.cooldownMinutes ?? staticCfg.rewards?.cooldownMinutes, 0, 1440, 180),
      maxPerDevicePerDay: clampRuntimeInt(serverCfg.rewards?.maxPerDevicePerDay ?? staticCfg.rewards?.maxPerDevicePerDay, 0, 100, 3),
      unlocksVipChannels:
        typeof serverCfg.rewards?.unlocksVipChannels === 'boolean'
          ? serverCfg.rewards.unlocksVipChannels
          : true,
      countsTowardDailyPass:
        typeof serverCfg.rewards?.countsTowardDailyPass === 'boolean'
          ? serverCfg.rewards.countsTowardDailyPass
          : true,
      anyRewardedAvailable:
        typeof serverCfg.rewards?.anyRewardedAvailable === 'boolean'
          ? Boolean(serverCfg.rewards.anyRewardedAvailable || syncedRewarded.rewardedEnabled)
          : Boolean(syncedRewarded.rewardedEnabled || syncedRewarded.hasServerTarget),
    },
    exclusions: getAdExclusionsConfig(),
  };
}

export function isRealVipActive(): boolean {
  return isClientVipActive();
}

function readRewardExpiredCooldown(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(REWARD_EXPIRED_PENDING_KEY);
    if (!raw) return null;
    const mins = parseInt(raw, 10);
    return isNaN(mins) ? 180 : Math.max(0, mins);
  } catch {
    return null;
  }
}

export function useAdGate() {
  const [adState, setAdState] = useState<AdGateState>(() => getAdGateState());
  const [userTier, setUserTier] = useState<UserAdTier>(() => resolveClientUserTier());
  const [adConfig, setAdConfig] = useState<AdFormatConfig>(() => getAdRuntimeConfig());
  const [expiredNotice, setExpiredNotice] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && localStorage.getItem(EXPIRED_NOTICE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [rewardExpiredNotice, setRewardExpiredNotice] = useState<number | null>(() => readRewardExpiredCooldown());

  useEffect(() => {
    const syncState = () => {
      const next = getAdGateState();
      setAdState(next);
      setUserTier(resolveClientUserTier());
      try {
        setExpiredNotice(localStorage.getItem(EXPIRED_NOTICE_KEY) === '1');
        setRewardExpiredNotice(readRewardExpiredCooldown());
      } catch {}
    };
    const syncConfig = () => setAdConfig(getAdRuntimeConfig());
    const onRewardExpiredOnce = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      const mins = typeof detail?.cooldownMinutes === 'number' ? detail.cooldownMinutes : readRewardExpiredCooldown();
      if (mins !== null && mins !== undefined) {
        setRewardExpiredNotice(Math.max(0, mins));
      }
    };

    syncState();
    syncConfig();

    if (getAdGateState() === 'free' && typeof window !== 'undefined' && !(window as any).__MRS_ADS_SERVER_CONFIG) {
      fetchDynamicAdConfig(false).then(() => syncConfig()).catch(() => {});
    }

    window.addEventListener('mrs_ads_state_change', syncState);
    window.addEventListener('mrs_ads_config_loaded', syncConfig);
    window.addEventListener('mrs_ads_view_change', syncConfig);
    window.addEventListener('hashchange', syncConfig);
    window.addEventListener('popstate', syncConfig);
    window.addEventListener('shahintv_adfree_updated', syncState);
    window.addEventListener('mrs_daily_pass_updated', syncState);
    window.addEventListener('mrs_reward_expired_once', onRewardExpiredOnce);
    window.addEventListener('storage', syncState);

    return () => {
      window.removeEventListener('mrs_ads_state_change', syncState);
      window.removeEventListener('mrs_ads_config_loaded', syncConfig);
      window.removeEventListener('mrs_ads_view_change', syncConfig);
      window.removeEventListener('hashchange', syncConfig);
      window.removeEventListener('popstate', syncConfig);
      window.removeEventListener('shahintv_adfree_updated', syncState);
      window.removeEventListener('mrs_daily_pass_updated', syncState);
      window.removeEventListener('mrs_reward_expired_once', onRewardExpiredOnce);
      window.removeEventListener('storage', syncState);
    };
  }, []);

  const dismissExpiredNotice = useCallback(() => {
    setExpiredNotice(false);
    try {
      localStorage.removeItem(EXPIRED_NOTICE_KEY);
    } catch {}
  }, []);

  const dismissRewardExpiredNotice = useCallback(() => {
    setRewardExpiredNotice(null);
    try {
      localStorage.removeItem(REWARD_EXPIRED_PENDING_KEY);
    } catch {}
  }, []);

  const openPrivacySettings = useCallback(() => {
    try {
      (window as any).MRS_ADS_OPEN_CONSENT?.();
    } catch {}
  }, []);

  return {
    adState,
    userTier,
    isFreeMode: adState === 'free',
    isVipLocked: adState === 'vip',
    isPending: adState === 'pending',
    adConfig,
    expiredNotice,
    dismissExpiredNotice,
    rewardExpiredNotice,
    dismissRewardExpiredNotice,
    openPrivacySettings,
  };
}
