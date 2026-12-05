export const GA_MEASUREMENT_ID = 'G-L1NB0LV3VX';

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
  trackGaEvent('vip_order_completed', {
    ...(cleanOrderId ? { transaction_id: cleanOrderId } : {}),
    ...(params.plan ? { plan: params.plan } : {}),
    ...(typeof params.months === 'number' && Number.isFinite(params.months) ? { months: params.months } : {}),
    ...(params.channel ? { channel: params.channel } : {}),
    ...(params.currency ? { currency: params.currency } : {}),
    ...(params.verificationMethod ? { verification_method: params.verificationMethod } : {}),
    ...(typeof params.autoActivated === 'boolean' ? { auto_activated: params.autoActivated } : {}),
    ...(params.source ? { source: params.source } : {}),
  });
  return true;
}
