import { useState, useEffect, useCallback } from 'react';
import { getDeviceId } from './codes';
import { getCachedEntitlement } from './mrsVip';
import { getAdGateState, getAdRuntimeConfig } from './useAdGate';
import {
  getRemainingTimestampSeconds,
  isDailyPassExpired,
  isTimestampExpired,
  parseTimestampMs,
} from './rewardEntitlement';

export const DAILY_PASS_STORAGE_KEY = 'mrs_daily_pass';
const SESSION_GATE_CLEARED_KEY = 'mrs_daily_session_cleared';

export type DailyGateTrigger = 'first_play' | 'app_open' | 'channel_switch' | 'viewing_timer';

export type AdFunnelEventName =
  | 'gate_shown'
  | 'ad_started'
  | 'ad_completed'
  | 'closed_early'
  | 'blocked_failed'
  | 'continued_to_channel'
  | 'reward_claimed'
  | 'vip_clicked_from_gate'
  | 'left_at_gate';

export interface DailyPassState {
  passToken?: string | null;
  tier: 'vip' | 'reward' | 'daily' | 'none';
  adsDone: number;
  adsRequired: number;
  baseAdsRequired?: number;
  peakMatchWindowActive?: boolean;
  dropOffAutoGuardActive?: boolean;
  autoSnappedToOneAd?: boolean;
  optimizerReason?: string | null;
  expiresAt: string | null;
  nextGateAt: string | null;
  day?: string;
  dayEndAt?: string | null;
  dayStartHour?: number;
  adFailureMode: 'allowOnce' | 'requireVip';
  failAllowAvailable: boolean;
  stage1SessionMarker?: string | null;
  updatedAt?: string;
}

export interface DailyStartSession {
  nonce: string;
  minWatchMs: number;
  adNumber: number;
  adsRequired: number;
  day: string;
  dayEndAt: string | null;
  testMode: boolean;
  preloadTimeoutMs: number;
}

function getApiBase(): string {
  if (typeof window === 'undefined') return '';
  return String((window as any).MRS_ADS_CONFIG?.apiBaseUrl || '').replace(/\/+$/, '');
}

function getSessionTabId(): string {
  if (typeof window === 'undefined') return 'ssr';
  try {
    const existing = window.sessionStorage.getItem('mrs_tab_session_id');
    if (existing) return existing;
    const generated = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    window.sessionStorage.setItem('mrs_tab_session_id', generated);
    return generated;
  } catch {
    return 'tab_mem';
  }
}

export function getStoredDailyPass(): DailyPassState {
  const cfg = getAdRuntimeConfig();
  const defaultState: DailyPassState = {
    passToken: null,
    tier: 'none',
    adsDone: 0,
    adsRequired: cfg.daily.effectiveRequiredAdsPerDay || cfg.daily.requiredAdsPerDay || 1,
    baseAdsRequired: cfg.daily.requiredAdsPerDay || 1,
    peakMatchWindowActive: Boolean(cfg.daily.peakMatchWindowActive),
    dropOffAutoGuardActive: Boolean(cfg.daily.dropOffAutoGuardActive),
    autoSnappedToOneAd: Boolean(cfg.daily.autoSnappedToOneAd),
    optimizerReason: cfg.daily.optimizerReason || null,
    expiresAt: null,
    nextGateAt: null,
    adFailureMode: cfg.daily.adFailureMode || 'allowOnce',
    failAllowAvailable: true,
    stage1SessionMarker: null,
  };

  if (typeof window === 'undefined') return defaultState;
  try {
    const raw = window.localStorage.getItem(DAILY_PASS_STORAGE_KEY);
    if (!raw) return defaultState;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultState;

    if (isDailyPassExpired(parsed)) {
      window.localStorage.removeItem(DAILY_PASS_STORAGE_KEY);
      return defaultState;
    }

    return {
      passToken: typeof parsed.passToken === 'string' ? parsed.passToken : null,
      tier: parsed.tier === 'vip' || parsed.tier === 'reward' || parsed.tier === 'daily' ? parsed.tier : 'none',
      adsDone: Math.max(0, Number(parsed.adsDone || 0)),
      adsRequired: Math.min(2, Math.max(1, Number(parsed.adsRequired ?? cfg.daily.effectiveRequiredAdsPerDay ?? cfg.daily.requiredAdsPerDay ?? 1))),
      baseAdsRequired: parsed.baseAdsRequired ? Math.min(2, Math.max(1, Number(parsed.baseAdsRequired))) : undefined,
      peakMatchWindowActive: Boolean(parsed.peakMatchWindowActive),
      dropOffAutoGuardActive: Boolean(parsed.dropOffAutoGuardActive),
      autoSnappedToOneAd: Boolean(parsed.autoSnappedToOneAd),
      optimizerReason: typeof parsed.optimizerReason === 'string' ? parsed.optimizerReason : null,
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
      nextGateAt: typeof parsed.nextGateAt === 'string' ? parsed.nextGateAt : null,
      day: typeof parsed.day === 'string' ? parsed.day : undefined,
      dayEndAt: typeof parsed.dayEndAt === 'string' ? parsed.dayEndAt : null,
      dayStartHour: typeof parsed.dayStartHour === 'number' ? parsed.dayStartHour : undefined,
      adFailureMode: parsed.adFailureMode === 'requireVip' ? 'requireVip' : 'allowOnce',
      failAllowAvailable: typeof parsed.failAllowAvailable === 'boolean' ? parsed.failAllowAvailable : true,
      stage1SessionMarker: typeof parsed.stage1SessionMarker === 'string' ? parsed.stage1SessionMarker : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return defaultState;
  }
}

export function saveStoredDailyPass(next: DailyPassState): DailyPassState {
  if (typeof window === 'undefined') return next;
  try {
    const prev = getStoredDailyPass();
    const merged: DailyPassState = {
      ...prev,
      ...next,
      passToken: next.passToken !== undefined ? next.passToken : prev.passToken,
      stage1SessionMarker: next.stage1SessionMarker !== undefined ? next.stage1SessionMarker : prev.stage1SessionMarker,
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(DAILY_PASS_STORAGE_KEY, JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent('mrs_daily_pass_updated', { detail: merged }));
    return merged;
  } catch {
    return next;
  }
}

export function getDailyTokenHeader(): string | null {
  const pass = getStoredDailyPass();
  if (!pass.passToken) return null;
  if (isDailyPassExpired(pass as unknown as Record<string, unknown>)) {
    return null;
  }
  return pass.passToken;
}

export function buildAuthAndDailyHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'x-device-id': getDeviceId(),
  };
  const ent = getCachedEntitlement();
  if (ent?.token) {
    headers.Authorization = `Bearer ${ent.token}`;
  }
  const dailyTok = getDailyTokenHeader();
  if (dailyTok) {
    headers['x-daily-token'] = dailyTok;
  }
  return headers;
}

export async function syncDailyStatus(): Promise<DailyPassState> {
  if (typeof window === 'undefined') return getStoredDailyPass();
  const base = getApiBase();
  const devId = getDeviceId();
  try {
    const res = await fetch(`${base}/api/daily/status?deviceId=${encodeURIComponent(devId)}`, {
      method: 'GET',
      headers: buildAuthAndDailyHeaders(),
      credentials: 'same-origin',
    });
    const json = await res.json().catch(() => null);
    const snap = json?.data || json;
    if (!res.ok || !snap || typeof snap !== 'object') {
      return getStoredDailyPass();
    }
    const prev = getStoredDailyPass();
    const dayRolledOver = Boolean(prev.day && snap.day && prev.day !== snap.day);
    return saveStoredDailyPass({
      passToken: dayRolledOver ? null : prev.passToken,
      tier: snap.tier || (dayRolledOver ? 'none' : prev.tier),
      adsDone: Number(snap.adsDone ?? 0),
      adsRequired: Math.min(2, Math.max(1, Number(snap.adsRequired ?? 1))),
      baseAdsRequired: snap.baseAdsRequired ? Math.min(2, Math.max(1, Number(snap.baseAdsRequired))) : undefined,
      peakMatchWindowActive: Boolean(snap.peakMatchWindowActive),
      dropOffAutoGuardActive: Boolean(snap.dropOffAutoGuardActive),
      autoSnappedToOneAd: Boolean(snap.autoSnappedToOneAd),
      optimizerReason: typeof snap.optimizerReason === 'string' ? snap.optimizerReason : null,
      expiresAt: snap.expiresAt ?? null,
      nextGateAt: snap.nextGateAt ?? null,
      day: snap.day,
      dayEndAt: snap.dayEndAt ?? null,
      dayStartHour: snap.dayStartHour,
      adFailureMode: snap.adFailureMode === 'requireVip' ? 'requireVip' : 'allowOnce',
      failAllowAvailable: typeof snap.failAllowAvailable === 'boolean' ? snap.failAllowAvailable : prev.failAllowAvailable,
      stage1SessionMarker: dayRolledOver ? null : prev.stage1SessionMarker,
    });
  } catch {
    return getStoredDailyPass();
  }
}

export async function startDailyAdSession(trigger: DailyGateTrigger = 'first_play'): Promise<DailyStartSession> {
  const base = getApiBase();
  const res = await fetch(`${base}/api/daily/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...buildAuthAndDailyHeaders(),
    },
    credentials: 'same-origin',
    body: JSON.stringify({
      deviceId: getDeviceId(),
      trigger,
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok || !json?.data) {
    const err = new Error(json?.error?.message || 'Unable to prepare short ad.') as Error & { code?: string };
    err.code = json?.error?.code;
    throw err;
  }
  return json.data as DailyStartSession;
}

export async function completeDailyAdSession(nonce: string): Promise<DailyPassState> {
  const base = getApiBase();
  const res = await fetch(`${base}/api/daily/complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...buildAuthAndDailyHeaders(),
    },
    credentials: 'same-origin',
    body: JSON.stringify({
      nonce,
      deviceId: getDeviceId(),
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok || !json?.data) {
    const err = new Error(json?.error?.message || 'Unable to verify ad completion.') as Error & { code?: string };
    err.code = json?.error?.code;
    throw err;
  }
  const d = json.data;
  const tabId = getSessionTabId();
  try {
    window.sessionStorage.setItem(SESSION_GATE_CLEARED_KEY, '1');
  } catch {}
  return saveStoredDailyPass({
    passToken: d.passToken || d.token || null,
    tier: d.tier || 'daily',
    adsDone: Number(d.adsDone ?? 1),
    adsRequired: Math.min(2, Math.max(1, Number(d.adsRequired ?? 1))),
    baseAdsRequired: d.baseAdsRequired ? Math.min(2, Math.max(1, Number(d.baseAdsRequired))) : undefined,
    peakMatchWindowActive: Boolean(d.peakMatchWindowActive),
    dropOffAutoGuardActive: Boolean(d.dropOffAutoGuardActive),
    autoSnappedToOneAd: Boolean(d.autoSnappedToOneAd),
    optimizerReason: typeof d.optimizerReason === 'string' ? d.optimizerReason : null,
    expiresAt: d.expiresAt ?? null,
    nextGateAt: d.nextGateAt ?? null,
    day: d.day,
    dayEndAt: d.dayEndAt ?? d.expiresAt ?? null,
    adFailureMode: getStoredDailyPass().adFailureMode,
    failAllowAvailable: getStoredDailyPass().failAllowAvailable,
    stage1SessionMarker: Number(d.adsDone || 0) === 1 ? tabId : null,
  });
}

export async function claimDailyFailAllow(reason = 'ad_load_timeout'): Promise<{ state: DailyPassState; message: string }> {
  const base = getApiBase();
  const res = await fetch(`${base}/api/daily/fail-allow`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...buildAuthAndDailyHeaders(),
    },
    credentials: 'same-origin',
    body: JSON.stringify({
      deviceId: getDeviceId(),
      reason,
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok || !json?.data) {
    const err = new Error(
      json?.error?.message || "Please allow ads to support M R S TV, or choose VIP."
    ) as Error & { code?: string };
    err.code = json?.error?.code;
    throw err;
  }
  const d = json.data;
  try {
    window.sessionStorage.setItem(SESSION_GATE_CLEARED_KEY, '1');
  } catch {}
  const saved = saveStoredDailyPass({
    passToken: d.passToken || null,
    tier: 'daily',
    adsDone: Number(d.adsDone ?? 1),
    adsRequired: Math.min(2, Math.max(1, Number(d.adsRequired ?? 1))),
    expiresAt: d.expiresAt ?? null,
    nextGateAt: null,
    day: d.day,
    dayEndAt: d.dayEndAt ?? d.expiresAt ?? null,
    adFailureMode: getStoredDailyPass().adFailureMode,
    failAllowAvailable: false,
  });
  return {
    state: saved,
    message: d.message || "We couldn't show the ad. Please allow ads to support us, or try VIP.",
  };
}

export function reportAdFunnelEvent(
  event: AdFunnelEventName,
  tier: 'none' | 'daily' | 'reward' | 'vip' = 'none',
  channelId?: string | null,
  reason?: string | null
): void {
  if (typeof window === 'undefined') return;
  if (getAdGateState() !== 'free') return;
  try {
    const base = getApiBase();
    fetch(`${base}/api/ads/funnel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildAuthAndDailyHeaders(),
      },
      credentials: 'same-origin',
      keepalive: true,
      body: JSON.stringify({
        deviceId: getDeviceId(),
        event,
        tier,
        channelId: channelId || undefined,
        reason: reason || undefined,
      }),
    }).catch(() => {});
  } catch {}
}

/**
 * Determines whether a channel playback request needs to show the friendly Daily Ad Gate right now.
 * - Paid VIP and 1h Reward VIP: NEVER prompted.
 * - Daily pass completed (adsDone >= adsRequired): NEVER prompted.
 * - When REQUIRED_ADS_PER_DAY === 2 and Ad #1 is done:
 *   Only prompt Ad #2 if this is a fresh visit/tab (stage1SessionMarker !== currentTabId)
 *   OR secondAdMinViewMinutes (nextGateAt) has elapsed. Never back-to-back during zapping.
 */
export function evaluateDailyGateNeed(
  status?: DailyPassState,
  options?: { isChannelSwitch?: boolean }
): { needed: boolean; trigger: DailyGateTrigger; adNumber: number; adsRequired: number } {
  if (typeof window === 'undefined') {
    return { needed: false, trigger: 'first_play', adNumber: 1, adsRequired: 1 };
  }
  const gateState = getAdGateState();
  if (gateState !== 'free') {
    return { needed: false, trigger: 'first_play', adNumber: 1, adsRequired: 1 };
  }

  const s = status || getStoredDailyPass();
  const adsRequired = Math.min(2, Math.max(1, Number(s.adsRequired || 1)));
  const isDailyExpired = isDailyPassExpired(s as unknown as Record<string, unknown>);
  const adsDone = isDailyExpired && s.tier === 'daily' ? 0 : Math.max(0, Number(s.adsDone || 0));

  if (s.tier === 'vip' || s.tier === 'reward' || (!isDailyExpired && adsDone >= adsRequired)) {
    return { needed: false, trigger: 'first_play', adNumber: adsDone, adsRequired };
  }

  if (adsDone === 0) {
    return {
      needed: true,
      trigger: options?.isChannelSwitch ? 'channel_switch' : 'first_play',
      adNumber: 1,
      adsRequired,
    };
  }

  // adsDone === 1 && adsRequired === 2
  const currentTabId = getSessionTabId();
  const isFreshVisit = Boolean(s.stage1SessionMarker && s.stage1SessionMarker !== currentTabId);
  const elapsedCooldown = Boolean(s.nextGateAt) && isTimestampExpired(s.nextGateAt);

  if (isFreshVisit) {
    return { needed: true, trigger: 'app_open', adNumber: 2, adsRequired: 2 };
  }
  if (elapsedCooldown) {
    return {
      needed: true,
      trigger: options?.isChannelSwitch ? 'channel_switch' : 'viewing_timer',
      adNumber: 2,
      adsRequired: 2,
    };
  }

  return { needed: false, trigger: 'first_play', adNumber: 1, adsRequired: 2 };
}

export function useDailyAdGate() {
  const [dailyStatus, setDailyStatus] = useState<DailyPassState>(() => getStoredDailyPass());

  const refreshDailyStatus = useCallback(() => {
    return syncDailyStatus().then((next) => {
      setDailyStatus(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (getAdGateState() === 'free') {
      refreshDailyStatus().catch(() => {});
    }

    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (detail && typeof detail === 'object') {
        setDailyStatus(detail);
      } else {
        setDailyStatus(getStoredDailyPass());
      }
    };
    const onConfigOrVipChange = () => {
      if (getAdGateState() === 'free') {
        refreshDailyStatus().catch(() => {});
      } else {
        setDailyStatus((prev) => ({ ...prev, tier: 'vip' }));
      }
    };
    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (getAdGateState() !== 'free') return;
      const cur = getStoredDailyPass();
      if (cur.tier === 'none' || !cur.passToken) {
        refreshDailyStatus().catch(() => {});
      }
    };

    window.addEventListener('mrs_daily_pass_updated', onUpdated);
    window.addEventListener('mrs_ads_config_loaded', onConfigOrVipChange);
    window.addEventListener('mrs_ads_state_change', onConfigOrVipChange);
    window.addEventListener('focus', onVisibilityOrFocus);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityOrFocus);
    }
    return () => {
      window.removeEventListener('mrs_daily_pass_updated', onUpdated);
      window.removeEventListener('mrs_ads_config_loaded', onConfigOrVipChange);
      window.removeEventListener('mrs_ads_state_change', onConfigOrVipChange);
      window.removeEventListener('focus', onVisibilityOrFocus);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      }
    };
  }, [refreshDailyStatus]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (getAdGateState() !== 'free') return;
    const expiryIso = dailyStatus.dayEndAt || dailyStatus.expiresAt;
    if (!expiryIso) return;
    const expiryMs = parseTimestampMs(expiryIso);
    if (Number.isNaN(expiryMs)) return;
    if (isTimestampExpired(expiryMs)) {
      setDailyStatus(getStoredDailyPass());
      refreshDailyStatus().catch(() => {});
      return;
    }
    const remainingSec = getRemainingTimestampSeconds(expiryMs);
    const delayMs = remainingSec > 0 ? remainingSec * 1000 + 1500 : 1500;
    const timer = window.setTimeout(() => {
      setDailyStatus(getStoredDailyPass());
      refreshDailyStatus().catch(() => {});
    }, Math.min(delayMs, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [dailyStatus.dayEndAt, dailyStatus.expiresAt, refreshDailyStatus]);

  return {
    dailyStatus,
    refreshDailyStatus,
  };
}
