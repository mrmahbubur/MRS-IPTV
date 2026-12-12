export const GA_MEASUREMENT_ID = 'G-L1NB0LV3VX';

export type ConversionFunnelSource =
  | 'home_match_perks'
  | 'pre_kickoff_match'
  | 'home_intermission'
  | 'intermission_nudge'
  | 'sports_failover_tip'
  | 'reward_expired'
  | 'plan_expired'
  | 'renewal_reminder'
  | 'vip_lock'
  | 'post_match'
  | 'daily_gate'
  | 'header'
  | 'sidebar'
  | 'mobile_bar'
  | 'footer'
  | 'banner_home_top'
  | 'banner_player_below'
  | 'account_modal'
  | 'referral_modal'
  | 'tv_gate'
  | 'android_tv_gate'
  | 'boot_sync'
  | 'direct';

const CONVERSION_FUNNEL_SOURCES: ReadonlySet<string> = new Set<ConversionFunnelSource>([
  'home_match_perks',
  'pre_kickoff_match',
  'home_intermission',
  'intermission_nudge',
  'sports_failover_tip',
  'reward_expired',
  'plan_expired',
  'renewal_reminder',
  'vip_lock',
  'post_match',
  'daily_gate',
  'header',
  'sidebar',
  'mobile_bar',
  'footer',
  'banner_home_top',
  'banner_player_below',
  'account_modal',
  'referral_modal',
  'tv_gate',
  'android_tv_gate',
  'boot_sync',
  'direct',
]);

const CONVERSION_SOURCE_STORAGE_KEY = 'mrs_ga_funnel_source';
const CONVERSION_SOURCE_TTL_MS = 30 * 60 * 1000;
let inMemoryLastConversionSource: ConversionFunnelSource = 'direct';

export function normalizeConversionSource(raw?: unknown): ConversionFunnelSource {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return 'direct';
  if (CONVERSION_FUNNEL_SOURCES.has(s)) {
    return s as ConversionFunnelSource;
  }
  if (s === 'mobile-bar' || s === 'mobile_head' || s === 'bottom_nav') return 'mobile_bar';
  if (s === 'hero' || s === 'home' || s === 'home-match-perks') return 'home_match_perks';
  if (s === 'player' || s === 'player-below') return 'banner_player_below';
  if (s === 'modal-banner' || s === 'daily-gate' || s === 'from_daily_gate') return 'daily_gate';
  if (s === 'vip_channel' || s === 'reward_prompt_vip_channel') return 'vip_lock';
  if (s === 'major_match_finished' || s === 'reward_prompt_major_match_finished') return 'post_match';
  if (s === 'reward_expired_notice' || s === 'first_time_vip_expiry_tip') return 'reward_expired';
  if (s === 'android_tv_gate_submit' || s === 'android-tv-gate') return 'android_tv_gate';
  if (s === 'boot_auto_claim' || s === 'boot-sync') return 'boot_sync';
  return 'direct';
}

export function setLastConversionSource(source: ConversionFunnelSource | string | undefined): ConversionFunnelSource {
  const normalized = normalizeConversionSource(source);
  inMemoryLastConversionSource = normalized;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CONVERSION_SOURCE_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage restrictions
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        CONVERSION_SOURCE_STORAGE_KEY,
        JSON.stringify({ source: normalized, updatedAt: Date.now() })
      );
    }
  } catch {
    // Ignore storage restrictions
  }
  return normalized;
}

export function getLastConversionSource(): ConversionFunnelSource {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const stored = sessionStorage.getItem(CONVERSION_SOURCE_STORAGE_KEY);
      if (stored) {
        return normalizeConversionSource(stored);
      }
    }
  } catch {
    // Ignore storage restrictions
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CONVERSION_SOURCE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed.source === 'string' &&
          typeof parsed.updatedAt === 'number' &&
          Date.now() - parsed.updatedAt <= CONVERSION_SOURCE_TTL_MS
        ) {
          return normalizeConversionSource(parsed.source);
        }
      }
    }
  } catch {
    // Ignore storage restrictions
  }
  return inMemoryLastConversionSource;
}

type GaParamValue = string | number | boolean | null | undefined;

function getGtag(): ((...args: any[]) => void) | null {
  if (typeof window === 'undefined') return null;
  const fn = (window as any).gtag;
  return typeof fn === 'function' ? fn : null;
}

export function trackGaEvent(
  eventName: string,
  params?: Record<string, GaParamValue>
): void {
  try {
    const gtag = getGtag();
    if (!gtag || !eventName) return;
    const sanitized: Record<string, string | number | boolean> = {};
    if (params && typeof params === 'object') {
      for (const [key, val] of Object.entries(params)) {
        if (val !== undefined && val !== null) {
          sanitized[key] = typeof val === 'string' ? val.slice(0, 120) : val;
        }
      }
    }
    gtag('event', eventName, sanitized);
  } catch {
    // Analytics must never interrupt playback or UI flows
  }
}

export function trackGaPageView(pagePath: string, pageTitle?: string): void {
  try {
    const gtag = getGtag();
    if (!gtag) return;
    gtag('config', GA_MEASUREMENT_ID, {
      page_path: pagePath || '/',
      ...(pageTitle ? { page_title: pageTitle.slice(0, 120) } : {}),
    });
  } catch {
    // Ignore GA dispatch errors
  }
}

const trackedCompletedOrderIds = new Set<string>();

export interface VipOrderCompletedTrackingParams {
  orderId?: string | null;
  plan?: string | null;
  months?: number | null;
  channel?: string | null;
  currency?: string | null;
  verificationMethod?: string | null;
  autoActivated?: boolean;
  source?: string | null;
}

export function trackVipOrderCompleted(params: VipOrderCompletedTrackingParams): boolean {
  const cleanOrderId = typeof params.orderId === 'string' ? params.orderId.trim() : '';
  if (cleanOrderId) {
    if (trackedCompletedOrderIds.has(cleanOrderId)) return false;
    try {
      const storageKey = `mrs_ga_vip_order_completed_${cleanOrderId}`;
      if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(storageKey) === '1') {
        trackedCompletedOrderIds.add(cleanOrderId);
        return false;
      }
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(storageKey, '1');
      }
    } catch {
      // Ignore sessionStorage restrictions
    }
    trackedCompletedOrderIds.add(cleanOrderId);
  }
  const explicitSource =
    typeof params.source === 'string' && params.source.trim()
      ? params.source.trim().slice(0, 120)
      : '';
  const resolvedSource = explicitSource || getLastConversionSource();
  trackGaEvent('vip_order_completed', {
    ...(cleanOrderId ? { transaction_id: cleanOrderId } : {}),
    ...(params.plan ? { plan: params.plan } : {}),
    ...(typeof params.months === 'number' && Number.isFinite(params.months) ? { months: params.months } : {}),
    ...(params.channel ? { channel: params.channel } : {}),
    ...(params.currency ? { currency: params.currency } : {}),
    ...(params.verificationMethod ? { verification_method: params.verificationMethod } : {}),
    ...(typeof params.autoActivated === 'boolean' ? { auto_activated: params.autoActivated } : {}),
    source: resolvedSource,
  });
  return true;
}
