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
