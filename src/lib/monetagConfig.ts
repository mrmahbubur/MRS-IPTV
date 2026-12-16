export const MONETAG_DEFAULT_VERIFICATION_ID = 'fa9656182dbc7301dcd9a2326441dcf3';
export const MONETAG_DEFAULT_VIGNETTE_ZONE_ID = '11242067';
export const MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID = '11242067';
export const MONETAG_DEFAULT_POPUNDER_ZONE_ID = '11226634';
export const MONETAG_DIRECT_BASE_URL = 'https://uplcm.com/4/';

export interface DynamicMonetagZone {
  id?: string;
  zoneId: string;
  url: string;
  format?: 'banner' | 'interstitial';
  label?: string;
}

export interface CanonicalMonetagZone {
  index: number;
  id: string;
  zoneId: string;
  url: string;
  network: 'Monetag Direct';
  format: 'banner' | 'interstitial';
  estimatedCpmUsd: number;
  name: string;
  label: string;
  headline: string;
  subtitle: string;
  description: string;
  ctaText: string;
  badge: string;
  accentColor: 'amber' | 'cyan' | 'emerald' | 'purple' | 'rose';
  imageUrl?: string;
  isMidnightOnly: boolean;
  showAllTime: boolean;
  category: 'social' | 'adult' | 'sports' | 'vip' | 'cinema';
}

const SAFE_ZONE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const UNSAFE_URL_CHARS_RE = /[\s\\<>`'"@#;|$*+,()![\]^{}\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/;
const NON_PRINTABLE_ASCII_URL_RE = /[^\x21-\x7E]/;
const ENCODED_UNSAFE_URL_SEQ_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f|20|21|22|23|24|25|26|27|28|29|2a|2b|2c|2e|2f|3a|3b|3c|3d|3e|3f|40|5b|5c|5d|5e|60|7b|7c|7d|7e|[89a-f][0-9a-f]|u[0-9a-f]{4})/i;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CANONICAL_IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._~-]{0,128}$/;
const SAFE_QUERY_STRING_RE = /^\?[A-Za-z0-9._~=&-]{1,128}$/;
const INVISIBLE_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;
const GENERAL_MALICIOUS_URL_CHARS_RE = /[\s\\<>`'"^{}|\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/;
const GENERAL_ENCODED_MALICIOUS_URL_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f|22|27|3c|3e|5c|60|7b|7c|7d|c0%a[ef]|c1%9c|e0%80%af|u00(?:2e|2f|5c)|252e)|%2e%2e(?:%2f|%5c|\/|\\)/i;
const UNSAFE_LOCAL_PATH_RE = /(?:^|[\/\\;])\.\.(?:$|[\/\\;])|%2e%2e(?:%2f|%5c|[\/\\;]|$)|%252e%252e|%c0%a[ef]|%c1%9c|%u00(?:2e|2f|5c)|%5c|%(?:0[0-9a-f]|1[0-9a-f]|7f)|[\s\0\\<>"'`^{}|\[\];\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/i;

export function hasMaliciousUrlChars(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return true;
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (GENERAL_MALICIOUS_URL_CHARS_RE.test(trimmed)) return true;
  if (GENERAL_ENCODED_MALICIOUS_URL_RE.test(trimmed)) return true;
  const withoutIpv6Authority = trimmed.replace(
    /^https?:\/\/\[[0-9a-f:.]+\](?::\d{1,5})?(?=[/?#]|$)/i,
    'https://ipv6-host'
  );
  if (/[\[\]]/.test(withoutIpv6Authority)) return true;
  return false;
}

export function hasUnsafeLocalPathTraversal(rawPath: unknown): boolean {
  if (typeof rawPath !== 'string') return true;
  return UNSAFE_LOCAL_PATH_RE.test(rawPath);
}

export function buildMonetagZoneUrlOrNull(zoneId: unknown): string | null {
  if (typeof zoneId !== 'string') return null;
  const clean = zoneId.trim();
  if (!SAFE_ZONE_ID_RE.test(clean)) return null;
  return `${MONETAG_DIRECT_BASE_URL}${clean}`;
}

export function buildMonetagZoneUrl(zoneId: string): string {
  return buildMonetagZoneUrlOrNull(zoneId) || `${MONETAG_DIRECT_BASE_URL}${MONETAG_DEFAULT_POPUNDER_ZONE_ID}`;
}

export const APPROVED_MONETAG_HOSTS = ['uplcm.com', 'monetag.com'] as const;
const APPROVED_PUBLIC_SITE_SUFFIXES = ['run.app', 'ai.studio', 'onrender.com', 'vercel.app'] as const;

export function isApprovedMonetagHostname(rawHost: unknown): boolean {
  if (typeof rawHost !== 'string') return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) return false;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  if (/[^a-z0-9.-]/.test(host)) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return false;
    if (label.startsWith('xn--')) return false;
  }
  return APPROVED_MONETAG_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

export interface ParsedHttpHostHeader {
  host: string;
  hostname: string;
  port: number | null;
}

export function parseSafeHttpHostHeader(rawHostHeader: unknown): ParsedHttpHostHeader | null {
  if (typeof rawHostHeader !== 'string') return null;
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.length > 259) return null;
  if (/[\s,@/\\?#%;<>`'"$^*+()!{}|=\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) {
    return null;
  }
  if (/[^\x21-\x7E]/.test(trimmed)) return null;

  // Canonical bracketed IPv6 loopback host (e.g. [::1] or [::1]:3000)
  if (trimmed.startsWith('[')) {
    const m = /^\[::1\](?::([1-9][0-9]{0,4}))?$/.exec(trimmed);
    if (!m) return null;
    let port: number | null = null;
    if (m[1]) {
      const parsedPort = Number.parseInt(m[1], 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
    }
    return {
      host: port !== null ? `[::1]:${port}` : '[::1]',
      hostname: '[::1]',
      port,
    };
  }

  if (trimmed.includes(']')) return null;

  const firstColon = trimmed.indexOf(':');
  let hostname = trimmed;
  let port: number | null = null;

  if (firstColon !== -1) {
    if (trimmed.indexOf(':', firstColon + 1) !== -1) return null; // Reject unbracketed IPv6 or extra colons
    hostname = trimmed.slice(0, firstColon);
    const portStr = trimmed.slice(firstColon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) return null;
    const parsedPort = Number.parseInt(portStr, 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    port = parsedPort;
  }

  if (!hostname || hostname.length > 253) return null;

  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return {
      host: port !== null ? `${hostname}:${port}` : hostname,
      hostname,
      port,
    };
  }

  if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return null;
  if (/[^a-z0-9.-]/.test(hostname)) return null;
  const labels = hostname.split('.');
  if (labels.length < 2) return null;

  if (labels.every((l) => /^\d+$/.test(l))) {
    if (!CANONICAL_IPV4_RE.test(hostname)) return null;
    return {
      host: port !== null ? `${hostname}:${port}` : hostname,
      hostname,
      port,
    };
  }

  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
    if (label.startsWith('xn--')) return null;
  }

  return {
    host: port !== null ? `${hostname}:${port}` : hostname,
    hostname,
    port,
  };
}

export function parseSafeForwardedHostHeader(
  rawForwardedHostHeader: unknown,
  maxHops = 5
): ParsedHttpHostHeader | null {
  if (typeof rawForwardedHostHeader !== 'string') return null;
  const trimmed = rawForwardedHostHeader.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (trimmed.startsWith(',') || trimmed.endsWith(',')) return null;
  if (/[\r\n\0\t\v\f\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) {
    return null;
  }
  const hops = trimmed.split(',');
  if (hops.length === 0 || hops.length > maxHops) return null;
  let primary: ParsedHttpHostHeader | null = null;
  for (const hop of hops) {
    const parsed = parseSafeHttpHostHeader(hop);
    if (!parsed) return null;
    if (!primary) primary = parsed;
  }
  return primary;
}

export function validateHostHeaders(
  rawHostHeader: unknown,
  rawForwardedHostHeader: unknown,
  rawHeaders?: unknown
): {
  ok: true;
  host: ParsedHttpHostHeader | null;
  forwardedHost: ParsedHttpHostHeader | null;
} | {
  ok: false;
  header: 'host' | 'x-forwarded-host';
  message: string;
} {
  if (Array.isArray(rawHeaders)) {
    let rawHostCount = 0;
    let rawForwardedHostCount = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = typeof rawHeaders[i] === 'string' ? rawHeaders[i].toLowerCase() : '';
      if (name === 'host') rawHostCount += 1;
      else if (name === 'x-forwarded-host') rawForwardedHostCount += 1;
    }
    if (rawHostCount > 1) {
      return { ok: false, header: 'host', message: 'Invalid duplicate Host header' };
    }
    if (rawForwardedHostCount > 1) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid duplicate X-Forwarded-Host header' };
    }
  }

  let host: ParsedHttpHostHeader | null = null;
  if (rawHostHeader !== undefined) {
    if (Array.isArray(rawHostHeader)) {
      return { ok: false, header: 'host', message: 'Invalid duplicate Host header' };
    }
    const parsedHost = parseSafeHttpHostHeader(rawHostHeader);
    if (!parsedHost) {
      return { ok: false, header: 'host', message: 'Invalid Host header format' };
    }
    host = parsedHost;
  }

  let forwardedHost: ParsedHttpHostHeader | null = null;
  if (rawForwardedHostHeader !== undefined) {
    if (Array.isArray(rawForwardedHostHeader)) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid duplicate X-Forwarded-Host header' };
    }
    const parsedForwarded = parseSafeForwardedHostHeader(rawForwardedHostHeader);
    if (!parsedForwarded) {
      return { ok: false, header: 'x-forwarded-host', message: 'Invalid X-Forwarded-Host header format' };
    }
    forwardedHost = parsedForwarded;
  }

  return { ok: true, host, forwardedHost };
}

export function isApprovedMonetagHostHeader(rawHostHeader: unknown): boolean {
  const parsed = parseSafeHttpHostHeader(rawHostHeader);
  if (!parsed || parsed.port !== null) return false;
  return isApprovedMonetagHostname(parsed.hostname);
}

export function isApprovedSiteHostHeader(
  rawHostHeader: unknown,
  allowedOrigins: readonly string[] = []
): boolean {
  const parsed = parseSafeHttpHostHeader(rawHostHeader);
  if (!parsed) return false;

  for (const rawOrigin of allowedOrigins) {
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) continue;
    try {
      const originUrl = new URL(rawOrigin.trim());
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') continue;
      const parsedAllowed = parseSafeHttpHostHeader(originUrl.host);
      if (parsedAllowed && parsedAllowed.host === parsed.host) {
        return true;
      }
    } catch {
      const parsedAllowed = parseSafeHttpHostHeader(rawOrigin);
      if (parsedAllowed && parsedAllowed.host === parsed.host) {
        return true;
      }
    }
  }

  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
    return false;
  }

  if (parsed.port !== null && parsed.port !== 443 && parsed.port !== 80) {
    return false;
  }

  return APPROVED_PUBLIC_SITE_SUFFIXES.some(
    (suffix) => parsed.hostname === suffix || parsed.hostname.endsWith(`.${suffix}`)
  );
}

export function hasUnsafePathSegments(rawPath: string): boolean {
  if (!rawPath) return false;
  if (rawPath.startsWith('//') || rawPath.includes('//') || rawPath.includes('\\')) return true;
  if (/[;@?#|$*+,()![\]^{}]/.test(rawPath)) return true;
  if (/%(?:2e|2f|5c|25|3b|40|7c|7b|7d|5b|5d|5e|22|27|3c|3e|60|28|29|21|0[0-9a-f]|1[0-9a-f]|7f|[89a-f][0-9a-f]|u[0-9a-f]{4})/i.test(rawPath)) return true;
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true;
    if (!SAFE_PATH_SEGMENT_RE.test(seg)) return true;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        return true;
      }
      if (!SAFE_PATH_SEGMENT_RE.test(decoded)) {
        return true;
      }
      if (/[\u0000-\u001F\u007F-\u009F<>`'"\s;@?#|$*+,()![\]^{}]/.test(decoded)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

export function isSafeMonetagZoneUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (UNSAFE_URL_CHARS_RE.test(trimmed) || NON_PRINTABLE_ASCII_URL_RE.test(trimmed)) return false;
  if (ENCODED_UNSAFE_URL_SEQ_RE.test(trimmed)) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;

  const afterScheme = trimmed.slice(8);
  const boundaryIdx = afterScheme.search(/[/?#]/);
  const rawAuthority = boundaryIdx === -1 ? afterScheme : afterScheme.slice(0, boundaryIdx);
  if (!rawAuthority || /[@:\\/%;]/.test(rawAuthority)) return false;
  if (!isApprovedMonetagHostname(rawAuthority)) return false;

  const rawRemainder = boundaryIdx === -1 ? '' : afterScheme.slice(boundaryIdx);
  const rawPathOnly = rawRemainder.split(/[?#]/)[0];
  if (!rawPathOnly || rawPathOnly === '/' || hasUnsafePathSegments(rawPathOnly)) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    if (parsed.hash) return false;
    if (!isApprovedMonetagHostname(parsed.hostname)) return false;
    if (!parsed.pathname || parsed.pathname === '/' || hasUnsafePathSegments(parsed.pathname)) return false;
    if (parsed.search && !SAFE_QUERY_STRING_RE.test(parsed.search)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Single authoritative registry of all 10 verified owner Monetag zones.
 */
export const MONETAG_CANONICAL_ZONES: CanonicalMonetagZone[] = [
  {
    index: 1,
    id: 'uplcm-11226634',
    zoneId: '11226634',
    url: 'https://uplcm.com/4/11226634',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.20,
    name: 'VIP Live Match Pass',
    label: 'Ultra-HD Sports & Match Priority Line',
    headline: 'Ultra-HD Sports & Live Match Priority Line',
    subtitle: 'High-speed sports streaming partner · Unlock 1 hour of ad-free HD TV now',
    description: 'Unlock 1 Hour of zero-buffer ad-free live cricket, football & PPV streams instantly.',
    ctaText: 'Unlock 1h Ad-Free VIP Pass',
    badge: '24/7 FEATURED',
    accentColor: 'amber',
    imageUrl: '/midnight_cinema_banner.jpg',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'sports',
  },
  {
    index: 2,
    id: 'uplcm-11683565',
    zoneId: '11683565',
    url: 'https://uplcm.com/4/11683565',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.35,
    name: 'Live Sports Score Alert',
    label: 'Live Sports Score & Goal Alert Feed',
    headline: 'Instant Goal & Wicket Real-Time Feed',
    subtitle: 'Real-time match notifications, cricket updates & high-bitrate streaming line',
    description: 'Follow every live match score & high-bitrate sports mirror with 60m VIP access.',
    ctaText: 'Activate Live Sports Pass',
    badge: 'LIVE SPORTS',
    accentColor: 'cyan',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'sports',
  },
  {
    index: 3,
    id: 'uplcm-11242745',
    zoneId: '11242745',
    url: 'https://uplcm.com/4/11242745',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.10,
    name: 'Sports Highlight Viral Hub',
    label: 'Sports Highlight & Match Replay Hub',
    headline: 'Trending Match Replays & Viral Clips',
    subtitle: 'Trending goals, viral sports clips & global Monetag partner line',
    description: 'Catch top sports highlights and claim a 1-hour ad-free VIP pass for all channels.',
    ctaText: 'Visit Hub · 1h Free VIP',
    badge: 'TRENDING',
    accentColor: 'emerald',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'social',
  },
  {
    index: 4,
    id: 'uplcm-11242069',
    zoneId: '11242069',
    url: 'https://uplcm.com/4/11242069',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.25,
    name: 'VIP Sports Fans Community',
    label: 'VIP Sports Fans Community Lounge',
    headline: 'Exclusive Match Chat & HD Fan Lounge',
    subtitle: 'Live fan chats, trending highlights & match stream discussions · 1h Free VIP',
    description: 'Connect with global sports fans and activate 60 minutes of uninterrupted streaming.',
    ctaText: 'Open Feed & Watch Ad-Free',
    badge: 'FAN CLUB',
    accentColor: 'purple',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'social',
  },
  {
    index: 5,
    id: 'uplcm-11242067',
    zoneId: '11242067',
    url: 'https://uplcm.com/4/11242067',
    network: 'Monetag Direct',
    format: 'interstitial',
    estimatedCpmUsd: 5.50,
    name: '24/7 VIP Cinema & Match Direct',
    label: '24/7 Exclusive HD Cinema & Live Broadcasts',
    headline: '24/7 Exclusive HD Cinema & Live Broadcasts',
    subtitle: 'Always-on spotlight partner · Tap to unlock 60 minutes of zero-ad streaming',
    description: 'Always-on Monetag spotlight · Visit ad to enjoy 1 hour completely ad-free.',
    ctaText: 'Enter Spotlight · 1h VIP',
    badge: '24/7 SPOTLIGHT',
    accentColor: 'rose',
    imageUrl: '/midnight_cinema_banner.jpg',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'cinema',
  },
  {
    index: 6,
    id: 'uplcm-11242742',
    zoneId: '11242742',
    url: 'https://uplcm.com/4/11242742',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.15,
    name: 'Global Sports Discussion Forum',
    label: 'Global Sports Discussion & Fixture Hub',
    headline: 'Pro Match Predictions & Live Odds Hub',
    subtitle: 'Verified Monetag broadcast line unlocking 60 minutes of uninterrupted TV',
    description: 'Verified broadcast partner · One tap unlocks 60 minutes of zero-ad TV.',
    ctaText: 'Claim 1-Hour Free VIP',
    badge: 'VERIFIED',
    accentColor: 'amber',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'social',
  },
  {
    index: 7,
    id: 'uplcm-11230440',
    zoneId: '11230440',
    url: 'https://uplcm.com/4/11230440',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.30,
    name: 'High-Yield Sports Media Feed',
    label: 'High-Speed Global IPTV Mirror Support',
    headline: 'High-Speed Global IPTV Mirror Support',
    subtitle: 'Instant sports updates and Monetag direct line keeping 8,890+ channels free',
    description: 'Keep 8,200+ international TV channels free & fast while unlocking 1h VIP mode.',
    ctaText: 'Support Server & Unlock VIP',
    badge: 'FAST LINE',
    accentColor: 'cyan',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'vip',
  },
  {
    index: 8,
    id: 'uplcm-11683560',
    zoneId: '11683560',
    url: 'https://uplcm.com/4/11683560',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.45,
    name: 'Trending Sports Media Channel',
    label: 'Prime Broadcast CDN & Zero-Lag Relay',
    headline: 'Prime Broadcast CDN & Zero-Lag Relay',
    subtitle: 'Top-tier partner network supporting zero-buffer TV & cinema streams',
    description: 'Top-tier Monetag stream line supporting ultra-low-latency sports & movie playback.',
    ctaText: 'Activate High-Speed Line',
    badge: 'PRIME CDN',
    accentColor: 'emerald',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'sports',
  },
  {
    index: 9,
    id: 'uplcm-9912130',
    zoneId: '9912130',
    url: 'https://uplcm.com/4/9912130',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.50,
    name: 'Viral Video & Sports Social Lounge',
    label: 'All-Day Cinema, Reels & Sports Lounge',
    headline: 'All-Day Cinema, Reels & Sports Lounge',
    subtitle: 'Claim 1 full hour of zero ads across all live TV & sports feeds right now',
    description: 'Claim 1 full hour of zero ads across Live TV & Sports feeds right now.',
    ctaText: 'Unlock 1-Hour VIP Now',
    badge: 'TOP ZONE',
    accentColor: 'purple',
    imageUrl: '/midnight_cinema_banner.jpg',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'cinema',
  },
  {
    index: 10,
    id: 'uplcm-11242744',
    zoneId: '11242744',
    url: 'https://uplcm.com/4/11242744',
    network: 'Monetag Direct',
    format: 'banner',
    estimatedCpmUsd: 4.60,
    name: 'Global Match Stream Network',
    label: 'International Match Stream Partner Network',
    headline: 'International Broadcast Partner Network',
    subtitle: 'Official 24/7 global Monetag line unlocking 60-min VIP streaming',
    description: 'Official 24/7 Monetag ad · Instant 60-minute ad-free VIP pass activation.',
    ctaText: 'Visit Partner & Watch Ad-Free',
    badge: 'GLOBAL VIP',
    accentColor: 'rose',
    isMidnightOnly: false,
    showAllTime: true,
    category: 'vip',
  },
];

export const MONETAG_DIRECT_URLS: string[] = MONETAG_CANONICAL_ZONES.map((z) => z.url);

export interface MonetagAdCapsPolicy {
  popunderCooldownMinutes: number;
  popunderMaxPerDay: number;
  interstitialCooldownSeconds: number;
  interstitialMaxPerDay: number;
  pushDelaySeconds: number;
  pushMinVisits: number;
  pushDeclineDays: number;
  emptySlotCollapseMs: number;
}

export interface MonetagRuntimeCaps {
  popunderCooldownMs: number;
  popunderMaxPerDay: number;
  interstitialCooldownMs: number;
  interstitialMaxPerDay: number;
  pushDelayMs: number;
  pushMinVisits: number;
  pushDeclineDays: number;
  emptySlotCollapseMs: number;
}

export const MONETAG_CAP_BOUNDS = {
  popunderCooldownMinutes: { min: 1, max: 1440, defaultVal: 30 },
  popunderMaxPerDay: { min: 0, max: 20, defaultVal: 3 },
  interstitialCooldownSeconds: { min: 15, max: 3600, defaultVal: 180 },
  interstitialMaxPerDay: { min: 0, max: 50, defaultVal: 12 },
  pushDelaySeconds: { min: 5, max: 600, defaultVal: 60 },
  pushMinVisits: { min: 1, max: 20, defaultVal: 2 },
  pushDeclineDays: { min: 1, max: 365, defaultVal: 30 },
  emptySlotCollapseMs: { min: 500, max: 15000, defaultVal: 4000 },
} as const;

export const MONETAG_DEFAULT_CAPS: MonetagRuntimeCaps = {
  popunderCooldownMs: MONETAG_CAP_BOUNDS.popunderCooldownMinutes.defaultVal * 60_000,
  popunderMaxPerDay: MONETAG_CAP_BOUNDS.popunderMaxPerDay.defaultVal,
  interstitialCooldownMs: MONETAG_CAP_BOUNDS.interstitialCooldownSeconds.defaultVal * 1000,
  interstitialMaxPerDay: MONETAG_CAP_BOUNDS.interstitialMaxPerDay.defaultVal,
  pushDelayMs: MONETAG_CAP_BOUNDS.pushDelaySeconds.defaultVal * 1000,
  pushMinVisits: MONETAG_CAP_BOUNDS.pushMinVisits.defaultVal,
  pushDeclineDays: MONETAG_CAP_BOUNDS.pushDeclineDays.defaultVal,
  emptySlotCollapseMs: MONETAG_CAP_BOUNDS.emptySlotCollapseMs.defaultVal,
};

export function clampMonetagCap(key: keyof typeof MONETAG_CAP_BOUNDS, raw: unknown): number {
  const bounds = MONETAG_CAP_BOUNDS[key];
  const n = Number(raw);
  if (!Number.isFinite(n)) return bounds.defaultVal;
  return Math.min(bounds.max, Math.max(bounds.min, Math.trunc(n)));
}

export function sanitizeMonetagCapsPolicy(raw: Partial<Record<keyof typeof MONETAG_CAP_BOUNDS, unknown>> | null | undefined): MonetagAdCapsPolicy {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    popunderCooldownMinutes: clampMonetagCap('popunderCooldownMinutes', input.popunderCooldownMinutes),
    popunderMaxPerDay: clampMonetagCap('popunderMaxPerDay', input.popunderMaxPerDay),
    interstitialCooldownSeconds: clampMonetagCap('interstitialCooldownSeconds', input.interstitialCooldownSeconds),
    interstitialMaxPerDay: clampMonetagCap('interstitialMaxPerDay', input.interstitialMaxPerDay),
    pushDelaySeconds: clampMonetagCap('pushDelaySeconds', input.pushDelaySeconds),
    pushMinVisits: clampMonetagCap('pushMinVisits', input.pushMinVisits),
    pushDeclineDays: clampMonetagCap('pushDeclineDays', input.pushDeclineDays),
    emptySlotCollapseMs: clampMonetagCap('emptySlotCollapseMs', input.emptySlotCollapseMs),
  };
}

export function toRuntimeCaps(caps: MonetagAdCapsPolicy): MonetagRuntimeCaps {
  return {
    popunderCooldownMs: caps.popunderCooldownMinutes * 60_000,
    popunderMaxPerDay: caps.popunderMaxPerDay,
    interstitialCooldownMs: caps.interstitialCooldownSeconds * 1000,
    interstitialMaxPerDay: caps.interstitialMaxPerDay,
    pushDelayMs: caps.pushDelaySeconds * 1000,
    pushMinVisits: caps.pushMinVisits,
    pushDeclineDays: caps.pushDeclineDays,
    emptySlotCollapseMs: caps.emptySlotCollapseMs,
  };
}

export class MonetagConfigValidationError extends Error {
  code: 'invalid_zone_id' | 'invalid_verification_id' | 'invalid_rewarded_url';
  field: string;
  constructor(
    code: 'invalid_zone_id' | 'invalid_verification_id' | 'invalid_rewarded_url',
    field: string,
    message: string
  ) {
    super(message);
    this.name = 'MonetagConfigValidationError';
    this.code = code;
    this.field = field;
  }
}

export interface ValidateIdOptions {
  field?: string;
  allowEmpty?: boolean;
}

export function validateMonetagZoneId(raw: unknown, opts: ValidateIdOptions & { allowEmpty: true }): string | null;
export function validateMonetagZoneId(raw: unknown, opts?: ValidateIdOptions): string;
export function validateMonetagZoneId(raw: unknown, opts: ValidateIdOptions = {}): string | null {
  const field = opts.field || 'zoneId';
  const allowEmpty = Boolean(opts.allowEmpty);
  if (raw === null) {
    if (allowEmpty) return null;
    throw new MonetagConfigValidationError('invalid_zone_id', field, `${field} cannot be null.`);
  }
  if (raw === undefined) {
    if (allowEmpty) return null;
    throw new MonetagConfigValidationError('invalid_zone_id', field, `${field} is required.`);
  }
  if (typeof raw !== 'string') {
    throw new MonetagConfigValidationError('invalid_zone_id', field, `${field} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (allowEmpty) return null;
    throw new MonetagConfigValidationError('invalid_zone_id', field, `${field} cannot be empty.`);
  }
  if (trimmed.length > 32) {
    throw new MonetagConfigValidationError('invalid_zone_id', field, `${field} must be 32 characters or fewer.`);
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(trimmed)) {
    throw new MonetagConfigValidationError(
      'invalid_zone_id',
      field,
      `${field} must be 1-32 alphanumeric, dash, or underscore characters.`
    );
  }
  return trimmed;
}

export function validateMonetagVerificationId(raw: unknown, opts: { field?: string } = {}): string {
  const field = opts.field || 'verificationId';
  if (raw === null) {
    throw new MonetagConfigValidationError('invalid_verification_id', field, `${field} cannot be null.`);
  }
  if (raw === undefined) {
    throw new MonetagConfigValidationError('invalid_verification_id', field, `${field} is required.`);
  }
  if (typeof raw !== 'string') {
    throw new MonetagConfigValidationError('invalid_verification_id', field, `${field} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MonetagConfigValidationError('invalid_verification_id', field, `${field} cannot be empty.`);
  }
  if (trimmed.length < 8 || trimmed.length > 64) {
    throw new MonetagConfigValidationError(
      'invalid_verification_id',
      field,
      `${field} must be 8-64 alphanumeric, dash, or underscore characters.`
    );
  }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(trimmed)) {
    throw new MonetagConfigValidationError(
      'invalid_verification_id',
      field,
      `${field} must be 8-64 alphanumeric, dash, or underscore characters.`
    );
  }
  return trimmed;
}

export function validateMonetagRewardedUrl(raw: unknown, opts: ValidateIdOptions = {}): string | null {
  const field = opts.field || 'monetag.rewarded.url';
  const allowEmpty = opts.allowEmpty !== false;
  if (raw === null || raw === undefined) {
    if (allowEmpty) return null;
    throw new MonetagConfigValidationError('invalid_rewarded_url', field, `${field} is required.`);
  }
  if (typeof raw !== 'string') {
    throw new MonetagConfigValidationError('invalid_rewarded_url', field, `${field} must be a string URL.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (allowEmpty) return null;
    throw new MonetagConfigValidationError('invalid_rewarded_url', field, `${field} cannot be empty.`);
  }
  if (!isSafeMonetagZoneUrl(trimmed)) {
    throw new MonetagConfigValidationError(
      'invalid_rewarded_url',
      field,
      `${field} must be a valid HTTPS URL on an approved Monetag domain (uplcm.com or monetag.com).`
    );
  }
  return new URL(trimmed).href;
}

export function sanitizeMonetagRewardedUrlStrict(raw: unknown): string | null {
  try {
    return validateMonetagRewardedUrl(raw, { allowEmpty: true });
  } catch {
    return null;
  }
}

export function sanitizeMonetagZoneIdStrict(raw: unknown): string | null {
  try {
    return validateMonetagZoneId(raw);
  } catch {
    return null;
  }
}

export function sanitizeMonetagVerificationIdStrict(raw: unknown): string | null {
  try {
    return validateMonetagVerificationId(raw);
  } catch {
    return null;
  }
}

export function findCanonicalMonetagZone(zoneId: unknown): CanonicalMonetagZone | null {
  const clean = sanitizeMonetagZoneIdStrict(zoneId);
  if (!clean) return null;
  return MONETAG_CANONICAL_ZONES.find((z) => z.zoneId === clean) || null;
}

export function sanitizeDynamicMonetagZones(rawZones: unknown): DynamicMonetagZone[] {
  if (!Array.isArray(rawZones)) return [];
  const seen = new Set<string>();
  const cleanList: DynamicMonetagZone[] = [];
  for (const item of rawZones) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const cleanZoneId = sanitizeMonetagZoneIdStrict(rec.zoneId);
    const cleanUrl = sanitizeMonetagRewardedUrlStrict(rec.url);
    if (!cleanZoneId || !cleanUrl || seen.has(cleanZoneId)) continue;
    seen.add(cleanZoneId);
    const format = rec.format === 'interstitial' ? 'interstitial' : rec.format === 'banner' ? 'banner' : undefined;
    const cleanId = sanitizeMonetagZoneIdStrict(rec.id) || `uplcm-${cleanZoneId}`;
    const rawLabel = typeof rec.label === 'string'
      ? rec.label.replace(INVISIBLE_CONTROL_CHARS_RE, '').trim().slice(0, 120)
      : '';
    cleanList.push({
      id: cleanId,
      zoneId: cleanZoneId,
      url: cleanUrl,
      ...(format ? { format } : {}),
      ...(rawLabel ? { label: rawLabel } : {}),
    });
  }
  return cleanList;
}

export interface ResolveMonetagZoneTargetOptions {
  zoneId?: unknown;
  explicitUrl?: unknown;
  zones?: unknown;
  fallbackZoneId?: unknown;
}

export function resolveMonetagZoneTargetUrl(options: ResolveMonetagZoneTargetOptions): string | null {
  const safeExplicit = sanitizeMonetagRewardedUrlStrict(options.explicitUrl);
  if (safeExplicit) return safeExplicit;

  const cleanZones = sanitizeDynamicMonetagZones(options.zones);
  const resolveById = (candidateId: unknown): string | null => {
    const cleanId = sanitizeMonetagZoneIdStrict(candidateId);
    if (!cleanId) return null;
    const dynamicMatch = cleanZones.find((z) => z.zoneId === cleanId);
    if (dynamicMatch) return dynamicMatch.url;
    const canonical = findCanonicalMonetagZone(cleanId);
    if (canonical) return canonical.url;
    return buildMonetagZoneUrlOrNull(cleanId);
  };

  return resolveById(options.zoneId) || resolveById(options.fallbackZoneId);
}

export function resolveMonetagInterstitialConfig(
  serverMonetagRaw: unknown,
  staticMonetagRaw: unknown,
  zones?: unknown
): { zoneId: string; url: string } {
  const serverMonetag = isPlainRecord(serverMonetagRaw) ? serverMonetagRaw : {};
  const staticMonetag = isPlainRecord(staticMonetagRaw) ? staticMonetagRaw : {};
  const serverNested = isPlainRecord(serverMonetag.interstitial) ? serverMonetag.interstitial : {};
  const staticNested = isPlainRecord(staticMonetag.interstitial) ? staticMonetag.interstitial : {};
  const staticVignette = isPlainRecord(staticMonetag.vignette) ? staticMonetag.vignette : {};

  const serverFlatIntId = sanitizeMonetagZoneIdStrict(serverMonetag.interstitialZoneId);
  const serverNestedIntId = sanitizeMonetagZoneIdStrict(serverNested.zoneId);
  const staticNestedIntId = sanitizeMonetagZoneIdStrict(staticNested.zoneId);
  const serverVigId = sanitizeMonetagZoneIdStrict(serverMonetag.vignetteZoneId);
  const staticVigId = sanitizeMonetagZoneIdStrict(staticVignette.zoneId);

  const zoneId =
    serverFlatIntId ||
    serverNestedIntId ||
    staticNestedIntId ||
    serverVigId ||
    staticVigId ||
    MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID;

  const serverExplicitUrl =
    (!serverFlatIntId || serverFlatIntId === zoneId) &&
    (!serverNestedIntId || serverNestedIntId === zoneId)
      ? sanitizeMonetagRewardedUrlStrict(serverNested.url)
      : null;

  const staticExplicitUrl =
    staticNestedIntId === zoneId
      ? sanitizeMonetagRewardedUrlStrict(staticNested.url)
      : null;

  const zonePool =
    zones !== undefined
      ? zones
      : Array.isArray(serverMonetag.zones) && serverMonetag.zones.length > 0
        ? serverMonetag.zones
        : staticMonetag.directZones;

  const url =
    resolveMonetagZoneTargetUrl({
      zoneId,
      explicitUrl: serverExplicitUrl || staticExplicitUrl,
      zones: zonePool,
      fallbackZoneId: MONETAG_DEFAULT_INTERSTITIAL_ZONE_ID,
    }) || buildMonetagZoneUrl(zoneId);

  return { zoneId, url };
}

export function resolveMonetagCoreZoneIds(
  serverMonetagRaw: unknown,
  staticMonetagRaw: unknown,
  zones?: unknown
): {
  verificationId: string;
  vignetteZoneId: string;
  vignetteUrl: string;
  interstitial: { zoneId: string; url: string };
  interstitialZoneId: string;
  interstitialUrl: string;
  popunderZoneId: string;
  popunderUrl: string;
} {
  const serverMonetag = isPlainRecord(serverMonetagRaw) ? serverMonetagRaw : {};
  const staticMonetag = isPlainRecord(staticMonetagRaw) ? staticMonetagRaw : {};
  const serverVignette = isPlainRecord(serverMonetag.vignette) ? serverMonetag.vignette : {};
  const staticVignette = isPlainRecord(staticMonetag.vignette) ? staticMonetag.vignette : {};
  const serverPopunder = isPlainRecord(serverMonetag.popunder) ? serverMonetag.popunder : {};
  const staticPopunder = isPlainRecord(staticMonetag.popunder) ? staticMonetag.popunder : {};

  const verificationId =
    sanitizeMonetagVerificationIdStrict(serverMonetag.verificationId) ||
    sanitizeMonetagVerificationIdStrict(staticMonetag.verificationId) ||
    MONETAG_DEFAULT_VERIFICATION_ID;

  const interstitial = resolveMonetagInterstitialConfig(serverMonetag, staticMonetag, zones);

  const serverVigId = sanitizeMonetagZoneIdStrict(serverMonetag.vignetteZoneId) || sanitizeMonetagZoneIdStrict(serverVignette.zoneId);
  const staticVigId = sanitizeMonetagZoneIdStrict(staticVignette.zoneId);
  const vignetteZoneId = serverVigId || staticVigId || MONETAG_DEFAULT_VIGNETTE_ZONE_ID;

  const serverPopId = sanitizeMonetagZoneIdStrict(serverMonetag.popunderZoneId) || sanitizeMonetagZoneIdStrict(serverPopunder.zoneId);
  const staticPopId = sanitizeMonetagZoneIdStrict(staticPopunder.zoneId);
  const popunderZoneId = serverPopId || staticPopId || MONETAG_DEFAULT_POPUNDER_ZONE_ID;

  const zonePool =
    zones !== undefined
      ? zones
      : Array.isArray(serverMonetag.zones) && serverMonetag.zones.length > 0
        ? serverMonetag.zones
        : staticMonetag.directZones;

  const vignetteExplicit =
    (!serverVigId || serverVigId === vignetteZoneId)
      ? sanitizeMonetagRewardedUrlStrict(serverVignette.url)
      : staticVigId === vignetteZoneId
        ? sanitizeMonetagRewardedUrlStrict(staticVignette.url)
        : null;

  const popunderExplicit =
    (!serverPopId || serverPopId === popunderZoneId)
      ? (sanitizeMonetagRewardedUrlStrict(serverPopunder.url) || sanitizeMonetagRewardedUrlStrict(serverPopunder.directZoneUrl))
      : staticPopId === popunderZoneId
        ? (sanitizeMonetagRewardedUrlStrict(staticPopunder.url) || sanitizeMonetagRewardedUrlStrict(staticPopunder.directZoneUrl))
        : null;

  const vignetteUrl =
    resolveMonetagZoneTargetUrl({
      zoneId: vignetteZoneId,
      explicitUrl: vignetteExplicit,
      zones: zonePool,
      fallbackZoneId: MONETAG_DEFAULT_VIGNETTE_ZONE_ID,
    }) || buildMonetagZoneUrl(vignetteZoneId);

  const popunderUrl =
    resolveMonetagZoneTargetUrl({
      zoneId: popunderZoneId,
      explicitUrl: popunderExplicit,
      zones: zonePool,
      fallbackZoneId: MONETAG_DEFAULT_POPUNDER_ZONE_ID,
    }) || buildMonetagZoneUrl(popunderZoneId);

  return {
    verificationId,
    vignetteZoneId,
    vignetteUrl,
    interstitial,
    interstitialZoneId: interstitial.zoneId,
    interstitialUrl: interstitial.url,
    popunderZoneId,
    popunderUrl,
  };
}

export interface SanitizedMonetagCoreSchema {
  verificationId: string;
  vignetteZoneId: string;
  interstitialZoneId: string;
  popunderZoneId: string;
  vignetteUrl: string;
  interstitialUrl: string;
  popunderUrl: string;
  rewardedZoneId: string | null;
  rewardedUrl: string | null;
  zones: DynamicMonetagZone[];
  hadInvalidFields: boolean;
}

export function sanitizeMonetagCoreSchema(
  rawMonetag: unknown,
  fallbackMonetag?: unknown
): SanitizedMonetagCoreSchema {
  const input = isPlainRecord(rawMonetag) ? rawMonetag : {};
  const core = resolveMonetagCoreZoneIds(input, fallbackMonetag);
  const zones = sanitizeDynamicMonetagZones(input.zones);
  const rewardedNested = isPlainRecord(input.rewarded) ? input.rewarded : {};

  const rawVer = input.verificationId;
  const rawVig = input.vignetteZoneId;
  const rawInt = input.interstitialZoneId;
  const rawPop = input.popunderZoneId;
  const rawRewZone = input.rewardedZoneId !== undefined ? input.rewardedZoneId : rewardedNested.zoneId;
  const rawRewUrl = input.rewardedUrl !== undefined ? input.rewardedUrl : rewardedNested.url;

  const cleanRewZone = sanitizeMonetagZoneIdStrict(rawRewZone);
  const cleanRewUrl = sanitizeMonetagRewardedUrlStrict(rawRewUrl);

  const hadInvalidFields = Boolean(
    (rawVer !== undefined && !sanitizeMonetagVerificationIdStrict(rawVer)) ||
      (rawVig !== undefined && !sanitizeMonetagZoneIdStrict(rawVig)) ||
      (rawInt !== undefined && !sanitizeMonetagZoneIdStrict(rawInt)) ||
      (rawPop !== undefined && !sanitizeMonetagZoneIdStrict(rawPop)) ||
      (rawRewZone !== undefined && rawRewZone !== null && String(rawRewZone).trim() !== '' && !cleanRewZone) ||
      (rawRewUrl !== undefined && rawRewUrl !== null && String(rawRewUrl).trim() !== '' && !cleanRewUrl) ||
      (Array.isArray(input.zones) && zones.length !== input.zones.length)
  );

  return {
    verificationId: core.verificationId,
    vignetteZoneId: core.vignetteZoneId,
    interstitialZoneId: core.interstitialZoneId,
    popunderZoneId: core.popunderZoneId,
    vignetteUrl: core.vignetteUrl,
    interstitialUrl: core.interstitialUrl,
    popunderUrl: core.popunderUrl,
    rewardedZoneId: cleanRewZone,
    rewardedUrl: cleanRewUrl,
    zones,
    hadInvalidFields,
  };
}

export interface SynchronizedMonetagRewardedConfig {
  rewardedEnabled: boolean;
  rewardedShowFn: string | null;
  rewardedZoneId: string | null;
  rewardedUrl: string | null;
  resolvedTargetUrl: string | null;
  hasExplicitServerUrl: boolean;
  hasExplicitServerZoneId: boolean;
  hasServerTarget: boolean;
}

function isPlainRecord(val: unknown): val is Record<string, any> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function hasOwn(obj: Record<string, any> | null | undefined, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

export function synchronizeMonetagRewardedConfig(
  serverMonetagRaw: unknown,
  staticMonetagRaw: unknown
): SynchronizedMonetagRewardedConfig {
  const serverMonetag = isPlainRecord(serverMonetagRaw) ? serverMonetagRaw : {};
  const staticMonetag = isPlainRecord(staticMonetagRaw) ? staticMonetagRaw : {};
  const serverNested = isPlainRecord(serverMonetag.rewarded) ? serverMonetag.rewarded : {};
  const staticNested = isPlainRecord(staticMonetag.rewarded) ? staticMonetag.rewarded : {};

  const hasFlatUrl = hasOwn(serverMonetag, 'rewardedUrl');
  const hasNestedUrl = hasOwn(serverNested, 'url');
  const hasExplicitServerUrl = hasFlatUrl || hasNestedUrl;

  const hasFlatZoneId = hasOwn(serverMonetag, 'rewardedZoneId');
  const hasNestedZoneId = hasOwn(serverNested, 'zoneId');
  const hasExplicitServerZoneId = hasFlatZoneId || hasNestedZoneId;

  const hasFlatShowFn = hasOwn(serverMonetag, 'rewardedShowFn');
  const hasNestedShowFn = hasOwn(serverNested, 'showFn');
  const hasExplicitServerShowFn = hasFlatShowFn || hasNestedShowFn;

  const serverShowFnRaw = hasFlatShowFn ? serverMonetag.rewardedShowFn : serverNested.showFn;
  const serverShowFn =
    typeof serverShowFnRaw === 'string' && isValidShowFnIdentifier(serverShowFnRaw)
      ? serverShowFnRaw.trim()
      : null;
  const staticShowFnStr =
    typeof staticNested.showFn === 'string' && isValidShowFnIdentifier(staticNested.showFn)
      ? staticNested.showFn.trim()
      : null;
  const hasStaticShowFn = typeof staticNested.showFn === 'function' || Boolean(staticShowFnStr);
  const rewardedShowFn = hasExplicitServerShowFn ? serverShowFn : staticShowFnStr;

  const serverZoneId = hasFlatZoneId
    ? sanitizeMonetagZoneIdStrict(serverMonetag.rewardedZoneId)
    : hasNestedZoneId
      ? sanitizeMonetagZoneIdStrict(serverNested.zoneId)
      : null;
  const staticZoneId = sanitizeMonetagZoneIdStrict(staticNested.zoneId);
  const rewardedZoneId = hasExplicitServerZoneId ? serverZoneId : staticZoneId;

  const serverUrl = hasFlatUrl
    ? sanitizeMonetagRewardedUrlStrict(serverMonetag.rewardedUrl)
    : hasNestedUrl
      ? sanitizeMonetagRewardedUrlStrict(serverNested.url)
      : null;
  const staticUrl =
    sanitizeMonetagRewardedUrlStrict(staticNested.url) ||
    sanitizeMonetagRewardedUrlStrict(staticNested.directZoneUrl);
  const serverChangedZoneOnly =
    !hasExplicitServerUrl &&
    hasExplicitServerZoneId &&
    Boolean(serverZoneId) &&
    serverZoneId !== staticZoneId;
  const rewardedUrl = hasExplicitServerUrl
    ? serverUrl
    : serverChangedZoneOnly
      ? null
      : staticUrl;

  const hasEffectiveShowFn = hasExplicitServerShowFn
    ? Boolean(rewardedShowFn)
    : typeof staticNested.showFn === 'function' || Boolean(staticShowFnStr);
  const hasServerTarget = Boolean(serverUrl || serverZoneId);
  const staticHasValidConfig = Boolean(
    staticNested.enabled &&
      (hasEffectiveShowFn ||
        Boolean(staticNested.snippet) ||
        Boolean(rewardedZoneId) ||
        Boolean(rewardedUrl))
  );
  const rewardedEnabled = Boolean(
    serverMonetag.rewardedEnabled ||
      serverNested.enabled ||
      staticHasValidConfig
  );

  const zones = Array.isArray(serverMonetag.zones) && serverMonetag.zones.length > 0
    ? serverMonetag.zones
    : staticMonetag.directZones;

  const resolvedTargetUrl = resolveMonetagZoneTargetUrl({
    zoneId: rewardedZoneId,
    explicitUrl: rewardedUrl,
    zones,
  });

  return {
    rewardedEnabled,
    rewardedShowFn,
    rewardedZoneId,
    rewardedUrl,
    resolvedTargetUrl,
    hasExplicitServerUrl,
    hasExplicitServerZoneId,
    hasServerTarget,
  };
}

export const SHOW_FN_SEGMENT_REGEX = /^[A-Za-z_$][A-Za-z0-9_$]{0,31}$/;

/**
 * Case-sensitive & case-insensitive blocklists for dynamic rewarded callback resolution.
 * Prevents prototype pollution, browser global/BOM/DOM sink resolution, code execution,
 * network/storage exfiltration, and reflection APIs.
 */
export const FORBIDDEN_SHOW_FN_SEGMENTS = new Set([
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  '__dirname',
  '__filename',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'AsyncGeneratorFunction',
  'Object',
  'Array',
  'Proxy',
  'Reflect',
  'Symbol',
  'BigInt',
  'String',
  'Number',
  'Boolean',
  'Promise',
  'RegExp',
  'Error',
  'JSON',
  'WeakRef',
  'FinalizationRegistry',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'queueMicrotask',
  'execScript',
  'alert',
  'confirm',
  'prompt',
  'print',
  'focus',
  'blur',
  'find',
  'stop',
  'fetch',
  'XMLHttpRequest',
  'sendBeacon',
  'EventSource',
  'RTCPeerConnection',
  'WebTransport',
  'Request',
  'Response',
  'Headers',
  'URL',
  'URLSearchParams',
  'Blob',
  'File',
  'FileReader',
  'FormData',
  'atob',
  'btoa',
  'open',
  'close',
  'opener',
  'frameElement',
  'location',
  'assign',
  'replace',
  'reload',
  'href',
  'origin',
  'document',
  'documentElement',
  'body',
  'head',
  'scripts',
  'styleSheets',
  'domain',
  'referrer',
  'cookie',
  'cookieStore',
  'caches',
  'createElement',
  'createRange',
  'createContextualFragment',
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'write',
  'writeln',
  'append',
  'appendChild',
  'src',
  'srcdoc',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'window',
  'self',
  'top',
  'parent',
  'frames',
  'globalThis',
  'global',
  'navigator',
  'serviceWorker',
  'ServiceWorker',
  'Notification',
  'Permissions',
  'clipboard',
  'Clipboard',
  'geolocation',
  'credentials',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'history',
  'pushState',
  'replaceState',
  'crypto',
  'postMessage',
  'importScripts',
  'WebSocket',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'MessageChannel',
  'MessagePort',
  'defineProperty',
  'defineProperties',
  'getOwnPropertyDescriptor',
  'getPrototypeOf',
  'setPrototypeOf',
  'freeze',
  'seal',
  'parse',
  'stringify',
  'Buffer',
  'process',
  'require',
  'module',
  'exports',
  'caller',
  'callee',
  'arguments',
  'apply',
  'call',
  'bind',
  'name',
  'length',
  'escape',
  'unescape',
  'encodeURI',
  'encodeURIComponent',
  'decodeURI',
  'decodeURIComponent',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'structuredClone',
  'reportError',
  'fetchLater',
  'openDatabase',
  'getComputedStyle',
  'matchMedia',
  'getSelection',
  'scrollTo',
  'scrollBy',
  'moveTo',
  'resizeTo',
  'trustedTypes',
  'customElements',
  'performance',
  'Intl',
  'WebAssembly',
  'Atomics',
  'SharedArrayBuffer',
  'ArrayBuffer',
  'DataView',
  'WeakMap',
  'WeakSet',
  'Map',
  'Set',
  'Date',
  'Math',
  'ShadowRoot',
  'MutationObserver',
  'ResizeObserver',
  'IntersectionObserver',
  'PerformanceObserver',
  'DOMParser',
  'XMLSerializer',
  'Range',
  'Selection',
  'subtle',
  'inspect',
]);

export const FORBIDDEN_SHOW_FN_LOWER = new Set(
  [
    ...Array.from(FORBIDDEN_SHOW_FN_SEGMENTS).map((s) => s.toLowerCase()),
    'this',
    'super',
    'class',
    'import',
    'export',
    'await',
    'async',
    'delete',
    'typeof',
    'void',
    'new',
    'in',
    'instanceof',
    'return',
    'throw',
    'try',
    'catch',
    'finally',
    'with',
    'yield',
    'let',
    'const',
    'var',
    'if',
    'else',
    'for',
    'while',
    'do',
    'switch',
    'case',
    'break',
    'continue',
    'default',
    'debugger',
    'enum',
    'extends',
    'implements',
    'interface',
    'package',
    'private',
    'protected',
    'public',
    'static',
    'null',
    'undefined',
    'true',
    'false',
  ]
);

export function isForbiddenShowFnSegment(seg: string): boolean {
  if (!SHOW_FN_SEGMENT_REGEX.test(seg)) return true;
  if (/^[_$]+$/.test(seg)) return true;
  if (/^__.*__$/.test(seg)) return true;
  if (FORBIDDEN_SHOW_FN_SEGMENTS.has(seg)) return true;
  if (FORBIDDEN_SHOW_FN_LOWER.has(seg.toLowerCase())) return true;
  return false;
}

export function validateShowFnSegment(seg: string): boolean {
  return !isForbiddenShowFnSegment(seg);
}

export function isValidShowFnIdentifier(fnName: string): boolean {
  if (typeof fnName !== 'string') return false;
  const trimmed = fnName.trim();
  if (!trimmed || trimmed.length > 64) return false;
  const parts = trimmed.split('.');
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((part) => validateShowFnSegment(part));
}

export const ALLOWED_EXTERNAL_SCRIPT_ATTRS = new Set([
  'src',
  'async',
  'defer',
  'type',
  'data-zone',
  'data-cfasync',
  'crossorigin',
  'referrerpolicy',
  'charset',
  'nomodule',
]);

const ALLOWED_SCRIPT_TYPES = new Set(['', 'text/javascript', 'application/javascript']);
const ALLOWED_CROSSORIGIN = new Set(['', 'anonymous', 'use-credentials']);
const ALLOWED_REFERRER_POLICY = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'strict-origin',
  'strict-origin-when-downgrade',
  'same-origin',
]);

export function isAllowedExternalScriptAttribute(attrNameRaw: string, attrValRaw: unknown): boolean {
  const attrName = String(attrNameRaw || '').trim().toLowerCase();
  if (!attrName || attrName.startsWith('on') || !ALLOWED_EXTERNAL_SCRIPT_ATTRS.has(attrName)) {
    return false;
  }
  if (
    typeof attrValRaw !== 'string' &&
    typeof attrValRaw !== 'boolean' &&
    (typeof attrValRaw !== 'number' || !Number.isFinite(attrValRaw))
  ) {
    return false;
  }
  const attrVal = String(attrValRaw).trim();
  if (/[<>`"'\r\n\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(attrVal)) {
    return false;
  }

  if (attrName === 'src') {
    return isSafeMonetagZoneUrl(attrVal);
  }
  if (attrName === 'type') {
    return ALLOWED_SCRIPT_TYPES.has(attrVal.toLowerCase());
  }
  if (attrName === 'data-zone') {
    return Boolean(sanitizeMonetagZoneIdStrict(attrVal));
  }
  if (attrName === 'data-cfasync') {
    const norm = attrVal.toLowerCase();
    return norm === 'true' || norm === 'false';
  }
  if (attrName === 'crossorigin') {
    return ALLOWED_CROSSORIGIN.has(attrVal.toLowerCase());
  }
  if (attrName === 'referrerpolicy') {
    return ALLOWED_REFERRER_POLICY.has(attrVal.toLowerCase());
  }
  if (attrName === 'async' || attrName === 'defer' || attrName === 'nomodule') {
    const norm = attrVal.toLowerCase();
    return norm === '' || norm === 'true' || norm === attrName;
  }
  if (attrName === 'charset') {
    return /^[a-z0-9_-]{2,20}$/i.test(attrVal);
  }
  return false;
}

export function sanitizeExternalScriptAttributes(attrs: Record<string, unknown> | null | undefined): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return clean;
  for (const key of Object.keys(attrs)) {
    const lowerKey = String(key || '').trim().toLowerCase();
    if (lowerKey === 'src') continue;
    const rawVal = attrs[key];
    if (
      typeof rawVal !== 'string' &&
      typeof rawVal !== 'boolean' &&
      (typeof rawVal !== 'number' || !Number.isFinite(rawVal))
    ) {
      continue;
    }
    const trimmed = String(rawVal).trim();
    if (!isAllowedExternalScriptAttribute(lowerKey, trimmed)) continue;
    clean[lowerKey] =
      lowerKey === 'data-zone'
        ? trimmed
        : trimmed.toLowerCase();
  }
  return clean;
}

const SNIPPET_OBFUSCATION_PATTERNS: RegExp[] = [
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/, // Control chars / null byte / C1 controls
  /[\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/, // Zero-width / line sep / bidi chars
  /&#(?:x[0-9a-f]+|\d+);/i, // Numeric HTML entities
  /&(?:colon|tab|newline);/i, // Named control HTML entities
  /\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|u\{[0-9a-f]+\}|[0-7]{1,3})/i, // JS hex/unicode/octal escapes
  /<!--|-->/, // HTML comments
];

const SNIPPET_DISALLOWED_INLINE_PATTERNS: RegExp[] = [
  /\b(?:javascript|vbscript)\s*:/i,
  /\bdata\s*:\s*(?:text\/html|application\/|image\/svg)/i,
  /\bblob\s*:/i,
  /<(?!\/?script\b)[a-z!?/]/i, // Any non-<script> HTML tag
  /\bon[a-z]{2,}\s*=/i, // Event handler attributes
  /\$\{/, // Template literal interpolation
  /\[\s*['"`]/, // Computed bracket string property access (e.g. win['eval'], ('')['sub']['constructor'])
  /\b(?:eval|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|execScript|setTimeout|setInterval|setImmediate|importScripts)\s*(?:\(|`)/,
  /\bnew\s+(?:Function|Proxy|WebSocket|Worker|SharedWorker|BroadcastChannel|EventSource|XMLHttpRequest|ActiveXObject|DOMParser|XMLSerializer)\b/i,
  /\b(?:Reflect|Proxy|DOMParser|XMLSerializer|ShadowRoot|MutationObserver|WebAssembly|trustedTypes|customElements)\b/,
  /\bimport\s*(?:\(|['"`])/i,
  /(?:^|[^\w$])(?:__proto__|prototype|constructor|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)\b/,
  /\bString\s*\.\s*(?:fromCharCode|fromCodePoint)\b/,
  /\b(?:atob|unescape|decodeURI|decodeURIComponent)\s*\(/,
  /\b(?:fetch|fetchLater|XMLHttpRequest|sendBeacon|EventSource|WebSocket)\b/,
  /\b(?:window|self|top|parent|frames|globalThis|document|localStorage|sessionStorage|indexedDB|caches|cookieStore|navigator|history)\s*(?:\[|\.)/,
  /\blocation\s*(?:\[|\.\s*(?:assign|replace|reload|href))/,
  /\b(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc|cookie)\s*(?:=|\+=)/,
  /\blocation\s*(?:=|\+=)/,
  /\b(?:localStorage|sessionStorage|indexedDB|cookieStore)\b/i,
  /\bwith\s*\(/,
];

function validateScriptAttributes(attrText: string): { hasSrc: boolean } {
  const seenAttrs = new Set<string>();
  let hasSrc = false;
  let cursor = 0;
  const attrRegex = /\s*([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?\s*/y;

  while (cursor < attrText.length) {
    attrRegex.lastIndex = cursor;
    const match = attrRegex.exec(attrText);
    if (!match || match[0].length === 0) {
      throw new Error('Rewarded snippet contains disallowed inline attributes.');
    }
    cursor = attrRegex.lastIndex;

    const attrName = match[1].toLowerCase();
    const attrVal = match[2] ?? match[3] ?? match[4] ?? '';

    if (attrName.startsWith('on') || !ALLOWED_EXTERNAL_SCRIPT_ATTRS.has(attrName) || seenAttrs.has(attrName)) {
      throw new Error('Rewarded snippet contains disallowed inline attributes.');
    }
    seenAttrs.add(attrName);

    if (/[<>`"'\r\n\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(attrVal)) {
      throw new Error('Rewarded snippet contains disallowed inline patterns.');
    }

    if (attrName === 'src') {
      if (!isSafeMonetagZoneUrl(attrVal)) {
        throw new Error('Rewarded snippet script src must use an approved HTTPS Monetag domain.');
      }
      hasSrc = true;
    } else if (attrName === 'type') {
      if (!ALLOWED_SCRIPT_TYPES.has(attrVal.trim().toLowerCase())) {
        throw new Error('Rewarded snippet contains disallowed inline script type.');
      }
    } else if (attrName === 'data-zone') {
      if (!sanitizeMonetagZoneIdStrict(attrVal)) {
        throw new Error('Rewarded snippet data-zone attribute is invalid.');
      }
    } else if (attrName === 'data-cfasync') {
      const norm = attrVal.trim().toLowerCase();
      if (norm !== 'true' && norm !== 'false') {
        throw new Error('Rewarded snippet data-cfasync attribute is invalid.');
      }
    } else if (attrName === 'crossorigin') {
      if (!ALLOWED_CROSSORIGIN.has(attrVal.trim().toLowerCase())) {
        throw new Error('Rewarded snippet crossorigin attribute is invalid.');
      }
    } else if (attrName === 'referrerpolicy') {
      if (!ALLOWED_REFERRER_POLICY.has(attrVal.trim().toLowerCase())) {
        throw new Error('Rewarded snippet referrerpolicy attribute is invalid.');
      }
    } else if (attrName === 'async' || attrName === 'defer' || attrName === 'nomodule') {
      const norm = attrVal.trim().toLowerCase();
      if (norm !== '' && norm !== 'true' && norm !== attrName) {
        throw new Error('Rewarded snippet boolean attribute is invalid.');
      }
    } else if (attrName === 'charset') {
      if (!/^[a-z0-9_-]{2,20}$/i.test(attrVal.trim())) {
        throw new Error('Rewarded snippet charset attribute is invalid.');
      }
    }
  }

  return { hasSrc };
}

function assertSafeInlineScriptContent(code: string): void {
  if (/<\/?script\b/i.test(code)) {
    throw new Error('Rewarded snippet inline code must not contain nested <script> tags.');
  }
  for (const pat of SNIPPET_OBFUSCATION_PATTERNS) {
    if (pat.test(code)) {
      throw new Error('Rewarded snippet contains disallowed inline encoding or control patterns.');
    }
  }
  for (const pat of SNIPPET_DISALLOWED_INLINE_PATTERNS) {
    if (pat.test(code)) {
      throw new Error('Rewarded snippet contains disallowed inline patterns.');
    }
  }
}

export function isSafeInlineAdSnippet(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  try {
    assertSafeInlineScriptContent(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function validateRewardedSnippetStrict(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new Error('Rewarded snippet must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 4096) {
    throw new Error('Rewarded snippet must be 4096 characters or fewer.');
  }

  for (const pat of SNIPPET_OBFUSCATION_PATTERNS) {
    if (pat.test(trimmed)) {
      throw new Error('Rewarded snippet contains disallowed inline encoding or control patterns.');
    }
  }

  const hasAnyTagSyntax = /<\/?[a-z!?/]/i.test(trimmed);
  if (hasAnyTagSyntax) {
    const scriptTagRegex = /<script\b([^<>]*)>([\s\S]*?)<\/script>/gi;
    let lastIndex = 0;
    let tagCount = 0;
    let match: RegExpExecArray | null;

    while ((match = scriptTagRegex.exec(trimmed)) !== null) {
      const between = trimmed.slice(lastIndex, match.index);
      if (between.trim().length > 0) {
        throw new Error('Rewarded snippet contains disallowed inline markup outside <script> tags.');
      }
      lastIndex = scriptTagRegex.lastIndex;
      tagCount += 1;
      if (tagCount > 3) {
        throw new Error('Rewarded snippet may contain at most 3 <script> tags.');
      }

      const attrs = match[1] || '';
      const body = match[2] || '';
      const { hasSrc } = validateScriptAttributes(attrs);

      if (hasSrc && body.trim().length > 0) {
        throw new Error('Rewarded snippet external <script src> tag must not contain inline code.');
      }
      if (!hasSrc && body.trim().length > 0) {
        assertSafeInlineScriptContent(body);
      }
    }

    const trailing = trimmed.slice(lastIndex);
    if (tagCount === 0 || trailing.trim().length > 0) {
      throw new Error('Rewarded snippet contains disallowed inline HTML tags.');
    }
    return trimmed;
  }

  assertSafeInlineScriptContent(trimmed);
  return trimmed;
}

