import { AdFreeState } from '../types';
import {
  activatePass,
  getCachedEntitlement,
  normalizeCodeForServer,
  redeemCode,
  type RegisteredDeviceInfo,
} from './mrsVip';
import {
  ENTITLEMENT_STORAGE_KEYS,
  clearVipCookieAndRuntimeFlag,
  getRemainingTimestampSeconds,
  isReferralRewardCode,
  isRewardEntitlementRecord,
  setVipCookieAndRuntimeFlag,
  validateAdFreeActivationRecord,
} from './rewardEntitlement';

export function getBrowserFingerprint(): string {
  try {
    const nav = typeof navigator !== 'undefined' ? navigator : ({} as any);
    const scr = typeof screen !== 'undefined' ? screen : ({} as any);

    const components = [
      nav.userAgent || '',
      nav.language || nav.userLanguage || '',
      nav.platform || '',
      nav.hardwareConcurrency || '',
      nav.deviceMemory || '',
      scr.width || '',
      scr.height || '',
      scr.colorDepth || '',
      Intl?.DateTimeFormat()?.resolvedOptions()?.timeZone || '',
    ];

    try {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 30;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.textBaseline = 'top';
        ctx.font = '14px sans-serif';
        ctx.fillStyle = '#f60';
        ctx.fillRect(10, 2, 60, 20);
        ctx.fillStyle = '#069';
        ctx.fillText('MrsTV-VIP', 4, 12);
        ctx.fillStyle = 'rgba(102, 204, 0, 0.7)';
        ctx.fillText('MrsTV-VIP', 6, 14);
        components.push(canvas.toDataURL());
      }
    } catch {}

    const rawString = components.join('||');
    let hash = 0;
    for (let i = 0; i < rawString.length; i++) {
      const char = rawString.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0;
    }
    return 'fp_' + Math.abs(hash).toString(36);
  } catch {
    return 'fp_default';
  }
}

function generateCryptoToken(byteCount = 16): string {
  const c: Crypto | undefined =
    (typeof globalThis !== 'undefined' && globalThis.crypto) ||
    (typeof window !== 'undefined' && (window.crypto || (window as any).msCrypto)) ||
    undefined;

  try {
    if (c && typeof c.getRandomValues === 'function') {
      const bytes = new Uint8Array(byteCount);
      c.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    if (c && typeof c.randomUUID === 'function') {
      return c.randomUUID().replace(/-/g, '');
    }
  } catch {}

  let pool = Date.now().toString(16);
  while (pool.length < byteCount * 2) {
    pool += Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  }
  return pool.slice(0, byteCount * 2);
}

export function getDeviceId(): string {
  try {
    let sessionId = sessionStorage.getItem('shahintv_session_id');
    if (!sessionId || !/^[A-Za-z0-9_-]{12,128}$/.test(sessionId)) {
      sessionId = `sess_${generateCryptoToken(12)}`;
      sessionStorage.setItem('shahintv_session_id', sessionId);
    }

    let persistentId = localStorage.getItem('shahintv_device_id');
    if (!persistentId || !/^[A-Za-z0-9_-]{12,128}$/.test(persistentId)) {
      persistentId = `dev_${generateCryptoToken(16)}`;
      localStorage.setItem('shahintv_device_id', persistentId);
    }

    const fpHash = getBrowserFingerprint();
    const compositeDeviceId = `STV_${fpHash}_${persistentId}`;
    sessionStorage.setItem('shahintv_device_id', compositeDeviceId);

    return compositeDeviceId;
  } catch {
    return 'STV_fp_fallback_device';
  }
}

export function parseDurationFromCode(codeRaw: string): 1 | 2 | 6 | 12 | null {
  const norm = normalizeCodeForServer(codeRaw);
  const mrsMatch = norm.match(/^MRS-(1M|2M|6M|12M)-/);
  if (mrsMatch) {
    const planNum = Number(mrsMatch[1].replace('M', ''));
    if (planNum === 1 || planNum === 2 || planNum === 6 || planNum === 12) return planNum;
  }
  const digitsOnly = norm.replace(/[^0-9]/g, '');
  if (!digitsOnly) return null;
  if (digitsOnly.endsWith('12')) return 12;
  if (digitsOnly.endsWith('6')) return 6;
  if (digitsOnly.endsWith('2')) return 2;
  if (digitsOnly.endsWith('1')) return 1;
  return null;
}

export function isValidCodeFormat(codeRaw: string): boolean {
  const norm = normalizeCodeForServer(codeRaw);
  if (/^MRS-(1M|2M|6M|12M)-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(norm)) return true;
  if (/^\d{10,12}$/.test(norm)) return true;
  return false;
}

export function calculateExpiryDate(startDate: Date, durationMonths: number): Date {
  const expiry = new Date(startDate.getTime());
  expiry.setMonth(expiry.getMonth() + durationMonths);
  return expiry;
}

export function getStoredAdFreeState(): AdFreeState {
  const deviceId = getDeviceId();
  const emptyState: AdFreeState = {
    isActive: false,
    code: '',
    deviceId,
    activatedAt: '',
    expiryDate: '',
    durationMonths: 1,
  };

  try {
    const isRewardRevoked = localStorage.getItem(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';
    const entitlement = getCachedEntitlement();
    const isRewardEntitlement = isRewardEntitlementRecord(entitlement);
    if (isRewardRevoked && isRewardEntitlement) {
      try { localStorage.removeItem(ENTITLEMENT_STORAGE_KEYS.entitlement); } catch {}
    } else if (entitlement && entitlement.expiresAt) {
      setVipCookieAndRuntimeFlag(entitlement.expiresAt);
      const isReward1h = isRewardEntitlement;
      const durMonths = isReward1h
        ? 0
        : entitlement.plan === '12m'
          ? 12
          : entitlement.plan === '6m'
            ? 6
            : entitlement.plan === '2m'
              ? 2
              : 1;
      return {
        isActive: true,
        isAdFree: true,
        code: isReward1h ? 'REWARD_1H_VIP' : 'VIP_PASS',
        deviceId,
        activatedAt: entitlement.activatedAt || new Date().toISOString(),
        expiryDate: entitlement.expiresAt,
        durationMonths: durMonths,
      };
    }

    // Legacy referral / server-backed state (never honor click-reward SPONSOR_REWARD_VIP)
    const raw = localStorage.getItem(ENTITLEMENT_STORAGE_KEYS.adFree);
    if (!raw) return emptyState;

    const data: AdFreeState & { revoked?: boolean; status?: string } = JSON.parse(raw);
    if (!data || !data.code || !data.expiryDate) {
      return emptyState;
    }

    const afCheck = validateAdFreeActivationRecord(data, {
      deviceRevoked: isRewardRevoked,
      deviceId,
      requireActiveState: false,
    });
    if (!afCheck.valid) {
      if (afCheck.reason !== 'inactive') {
        localStorage.removeItem(ENTITLEMENT_STORAGE_KEYS.adFree);
        if (afCheck.reason === 'expired' || afCheck.reason === 'invalid_expiry') {
          clearVipCookieAndRuntimeFlag();
        }
      }
      return emptyState;
    }

    const upperDataCode = String(data.code || '').trim().toUpperCase();
    // Honor explicit referral / Camellia reward passes or server-backed sponsor/VIP passes paired with cached entitlement
    const isReferralReward = isReferralRewardCode(upperDataCode);
    if (!isReferralReward && !entitlement) {
      return emptyState;
    }
    if (!isReferralReward && entitlement?.token) {
      setVipCookieAndRuntimeFlag(entitlement.expiresAt || data.expiryDate);
    }
    return {
      ...data,
      deviceId,
      isActive: true,
      isAdFree: true,
    };
  } catch {
    clearVipCookieAndRuntimeFlag();
    return emptyState;
  }
}

export type ActivateCodeStatus =
  | 'activated'
  | 'extended'
  | 'invalid_format'
  | 'invalid_code'
  | 'expired'
  | 'revoked'
  | 'device_limit'
  | 'already_used'
  | 'rate_limited'
  | 'invalid_email'
  | 'network_error'
  | 'error';

export type ActivateCodeErrorCategory =
  | 'device_limit'
  | 'expired'
  | 'rate_limited'
  | 'validation'
  | 'revoked'
  | 'ownership'
  | 'network'
  | 'unknown';

export type ActivateCodeSuggestedAction =
  | 'manage_devices'
  | 'buy_vip'
  | 'wait_cooldown'
  | 'check_code'
  | 'check_email'
  | 'contact_support'
  | 'retry';

export interface ActivateCodeErrorDetails {
  category: ActivateCodeErrorCategory;
  title: string;
  hint: string;
  recoverable: boolean;
  suggestedAction: ActivateCodeSuggestedAction;
  httpStatus?: number;
  retryAfterSeconds?: number;
  deviceLimit?: number;
  devicesCount?: number;
  expiredAt?: string;
  expiredAtFormatted?: string;
  plan?: string;
  planLabel?: string;
}

export interface ActivateCodeResult {
  success: boolean;
  activationStatus: ActivateCodeStatus;
  message: string;
  state?: AdFreeState;
  errorCode?: string;
  friendlyCode?: string;
  status?: number;
  fields?: Record<string, string> | null;
  retryAfterSeconds?: number;
  extended?: boolean;
  plan?: string;
  planLabel?: string;
  durationMonths?: 1 | 2 | 6 | 12;
  durationDays?: number;
  activatedAt?: string;
  expiresAt?: string;
  expiresAtFormatted?: string;
  expiredAt?: string;
  expiredAtFormatted?: string;
  daysRemaining?: number;
  email?: string;
  deviceLimit?: number;
  devicesCount?: number;
  devices?: RegisteredDeviceInfo[];
  errorDetails?: ActivateCodeErrorDetails;
}

export interface VipDeepLinkTarget {
  shouldOpen: boolean;
  tab: 'packages' | 'redeem' | 'perks';
  months?: 1 | 2 | 6 | 12;
  code?: string;
  email?: string;
}

/**
 * Parses URL query parameters, hash fragments, and path routes for deep-linking directly into
 * a specific PremiumModal tab or pre-filled redemption code (?vipTab=redeem, ?code=MRS-..., #vip-redeem/MRS-..., /redeem/MRS-...).
 */
export function parseVipDeepLink(search = '', hash = '', pathname = ''): VipDeepLinkTarget {
  const result: VipDeepLinkTarget = {
    shouldOpen: false,
    tab: 'packages',
  };

  try {
    const rawHash = String(hash || '').trim();
    const [hashBaseRaw, hashQueryRaw = ''] = rawHash.split('?');
    const cleanHash = hashBaseRaw.toLowerCase();
    const hashParams = new URLSearchParams(hashQueryRaw);
    const cleanSearch = String(search || '').replace(/^\?/, '');
    const searchParams = new URLSearchParams(cleanSearch);

    const getParam = (name: string): string | null =>
      searchParams.get(name) ?? hashParams.get(name);

    const validTabs = new Set(['packages', 'redeem', 'perks']);
    const normalizeTab = (val: string | null): 'packages' | 'redeem' | 'perks' | null => {
      if (!val) return null;
      const v = val.trim().toLowerCase();
      if (v === 'redeem' || v === 'activate' || v === 'code') return 'redeem';
      if (v === 'perks' || v === 'benefits' || v === 'faq') return 'perks';
      if (v === 'packages' || v === 'plans' || v === 'buy' || v === 'pricing') return 'packages';
      return validTabs.has(v) ? (v as 'packages' | 'redeem' | 'perks') : null;
    };

    const rawCode = getParam('code') || getParam('vipCode') || getParam('passCode');
    if (rawCode && rawCode.trim()) {
      result.code = rawCode.trim();
      result.shouldOpen = true;
      result.tab = 'redeem';
    }

    const rawEmail = getParam('email');
    if (rawEmail && rawEmail.trim() && rawEmail.includes('@')) {
      result.email = rawEmail.trim();
    }

    const rawMonths = Number(getParam('months') || getParam('plan'));
    if (rawMonths === 1 || rawMonths === 2 || rawMonths === 6 || rawMonths === 12) {
      result.months = rawMonths;
    }

    const rawVipTab = normalizeTab(getParam('vipTab') || getParam('vip_tab'));
    const rawVipFlag = getParam('vip');
    const rawModal = (getParam('modal') || '').trim().toLowerCase();
    const rawTab = normalizeTab(getParam('tab'));

    if (rawVipTab) {
      result.shouldOpen = true;
      result.tab = rawVipTab;
    } else if (rawVipFlag) {
      const normalizedVip = normalizeTab(rawVipFlag);
      result.shouldOpen = true;
      if (normalizedVip) {
        result.tab = normalizedVip;
      } else if (rawTab) {
        result.tab = rawTab;
      }
    } else if ((rawModal === 'vip' || rawModal === 'premium') && rawTab) {
      result.shouldOpen = true;
      result.tab = rawTab;
    } else if (rawModal === 'vip' || rawModal === 'premium') {
      result.shouldOpen = true;
    }

    // Extract path-based segments from either hash (#vip-redeem/CODE, #redeem/CODE) or pathname (/redeem/CODE)
    const inspectRoute = (routeStr: string, originalCaseStr: string) => {
      if (!routeStr) return;
      const pkgMonthsMatch = routeStr.match(/^vip[-/]?(1|2|6|12)m$/i);
      if (pkgMonthsMatch && pkgMonthsMatch[1]) {
        const parsedMonths = Number(pkgMonthsMatch[1]) as 1 | 2 | 6 | 12;
        result.shouldOpen = true;
        if (!rawVipTab && !result.code) result.tab = 'packages';
        if (!result.months) result.months = parsedMonths;
        return;
      }
      if (
        routeStr === 'vip' ||
        routeStr === 'vip-packages' ||
        routeStr === 'vip/packages'
      ) {
        result.shouldOpen = true;
        if (!rawVipTab && !result.code) result.tab = 'packages';
        return;
      }
      if (
        routeStr === 'vip-perks' ||
        routeStr === 'vip/perks' ||
        routeStr === 'perks'
      ) {
        result.shouldOpen = true;
        result.tab = 'perks';
        return;
      }
      if (
        routeStr === 'vip-redeem' ||
        routeStr === 'vip/redeem' ||
        routeStr === 'redeem-vip' ||
        routeStr === 'redeem'
      ) {
        result.shouldOpen = true;
        result.tab = 'redeem';
        return;
      }
      const codeSubMatch = originalCaseStr.match(/^(?:vip[-/])?redeem\/([^/?#]+)/i);
      if (codeSubMatch && codeSubMatch[1]) {
        result.shouldOpen = true;
        result.tab = 'redeem';
        if (!result.code) {
          try {
            result.code = decodeURIComponent(codeSubMatch[1]).trim();
          } catch {
            result.code = codeSubMatch[1].trim();
          }
        }
      }
    };

    if (cleanHash.startsWith('#')) {
      const strippedLower = cleanHash.slice(1).replace(/^\/+|\/+$/g, '');
      const strippedOriginal = hashBaseRaw.slice(1).replace(/^\/+|\/+$/g, '');
      if (strippedLower.startsWith('code=')) {
        const inlineCode = strippedOriginal.slice(5).trim();
        if (inlineCode) {
          result.shouldOpen = true;
          result.tab = 'redeem';
          result.code = result.code || inlineCode;
        }
      } else {
        inspectRoute(strippedLower, strippedOriginal);
      }
    }

    if (pathname) {
      const rawPath = String(pathname || '').trim().replace(/^\/+|\/+$/g, '');
      if (rawPath) {
        inspectRoute(rawPath.toLowerCase(), rawPath);
      }
    }
  } catch {
    // ignore malformed search/hash/pathname
  }

  return result;
}

function mapErrorCodeToActivationStatus(errorCode?: string, status?: number): ActivateCodeStatus {
  const normalized = String(errorCode || '').trim().toUpperCase();
  if (normalized === 'INVALID_FORMAT') return 'invalid_format';
  if (normalized === 'INVALID_CODE' || status === 404) return 'invalid_code';
  if (normalized === 'EXPIRED' || status === 410) return 'expired';
  if (normalized === 'REVOKED' || normalized === 'NOT_ACTIVE' || status === 403) return 'revoked';
  if (normalized === 'DEVICE_LIMIT' || normalized === 'DEVICE_MISMATCH' || normalized === 'DEVICE_REMOVED') {
    return 'device_limit';
  }
  if (normalized === 'ALREADY_USED') return 'already_used';
  if (normalized === 'TOO_MANY_ATTEMPTS' || normalized === 'RATE_LIMITED' || status === 429) {
    return 'rate_limited';
  }
  if (normalized === 'INVALID_EMAIL') return 'invalid_email';
  if (normalized === 'NETWORK') return 'network_error';
  return 'error';
}

function extractRetryAfterSeconds(message?: string): number | undefined {
  if (!message) return undefined;
  const match = String(message).match(/(\d+)\s*(?:s\b|sec(?:ond)?s?\b)/i);
  if (match) {
    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  const minMatch = String(message).match(/(\d+)\s*minute\(?s?\)?/i);
  if (minMatch) {
    const parsedMins = Number(minMatch[1]);
    return Number.isFinite(parsedMins) && parsedMins > 0 ? parsedMins * 60 : undefined;
  }
  return undefined;
}

function formatOptionalDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleDateString();
}

export function buildActivateCodeErrorDetails(input: {
  activationStatus: ActivateCodeStatus;
  status?: number;
  retryAfterSeconds?: number;
  deviceLimit?: number;
  devicesCount?: number;
  expiredAt?: string;
  expiredAtFormatted?: string;
  plan?: string;
  planLabel?: string;
}): ActivateCodeErrorDetails {
  const expiredFormatted = input.expiredAtFormatted || formatOptionalDate(input.expiredAt);
  const base = {
    httpStatus: input.status,
    retryAfterSeconds: input.retryAfterSeconds,
    deviceLimit: input.deviceLimit,
    devicesCount: input.devicesCount,
    expiredAt: input.expiredAt,
    expiredAtFormatted: expiredFormatted,
    plan: input.plan,
    planLabel: input.planLabel,
  };

  switch (input.activationStatus) {
    case 'device_limit': {
      const limitLabel = typeof input.deviceLimit === 'number' ? `${input.deviceLimit}-device` : 'device';
      return {
        ...base,
        category: 'device_limit',
        title: typeof input.deviceLimit === 'number' ? `${input.deviceLimit}-Device Limit Reached` : 'Device Limit Reached',
        hint: `This pass reached its ${limitLabel} limit. Open Account & Devices on an already-linked device to remove an old slot, or message support.`,
        recoverable: true,
        suggestedAction: 'manage_devices',
      };
    }
    case 'already_used':
      return {
        ...base,
        category: 'ownership',
        title: 'Activation Code Already Redeemed',
        hint: 'If this code belongs to your account, enter the matching checkout email above or check Account & Devices.',
        recoverable: true,
        suggestedAction: 'contact_support',
      };
    case 'rate_limited':
      return {
        ...base,
        category: 'rate_limited',
        title: 'Too Many Failed Attempts',
        hint: input.retryAfterSeconds
          ? `Verification is temporarily paused for ${input.retryAfterSeconds}s to protect your pass code.`
          : 'Please wait a moment before trying another activation code.',
        recoverable: true,
        suggestedAction: 'wait_cooldown',
      };
    case 'expired':
      return {
        ...base,
        category: 'expired',
        title: 'Activation Code Expired',
        hint: expiredFormatted
          ? `This ${input.planLabel ? `${input.planLabel} ` : ''}VIP pass expired on ${expiredFormatted}. Choose a new VIP Pass plan below to continue.`
          : 'This pass has reached its expiration date. Choose a new VIP Pass plan below to continue ad-free streaming.',
        recoverable: true,
        suggestedAction: 'buy_vip',
      };
    case 'revoked':
      return {
        ...base,
        category: 'revoked',
        title: 'Activation Code Disabled',
        hint: 'This code is currently disabled or revoked. Contact admin support with your payment order details.',
        recoverable: false,
        suggestedAction: 'contact_support',
      };
    case 'invalid_format':
      return {
        ...base,
        category: 'validation',
        title: 'Invalid Code Format',
        hint: 'Use the full format sent to your email (e.g. MRS-1M-XXXX-XXXX-XXXX or your 10-12 digit legacy pass code).',
        recoverable: true,
        suggestedAction: 'check_code',
      };
    case 'invalid_code':
      return {
        ...base,
        category: 'validation',
        title: 'Activation Code Not Found',
        hint: 'Double-check every character in your email (or spam folder), or purchase a new VIP Pass if you do not have one yet.',
        recoverable: true,
        suggestedAction: 'buy_vip',
      };
    case 'invalid_email':
      return {
        ...base,
        category: 'validation',
        title: 'Invalid Account Email',
        hint: 'Enter a valid email address or leave the email box blank to activate without account linking.',
        recoverable: true,
        suggestedAction: 'check_email',
      };
    case 'network_error':
      return {
        ...base,
        category: 'network',
        title: 'Connection Unavailable',
        hint: 'Unable to reach the verification server right now. Check your internet connection and try again.',
        recoverable: true,
        suggestedAction: 'retry',
      };
    default:
      return {
        ...base,
        category: 'unknown',
        title: 'Could Not Activate Code',
        hint: 'Verify your code and try again, or contact support if your order was recently confirmed.',
        recoverable: true,
        suggestedAction: 'contact_support',
      };
  }
}

/**
 * Strict server-verified VIP activation via POST /api/activate (and fallback to POST /api/redeem).
 * Never falls back to hardcoded offline codes.
 */
export async function activateAdFreeCode(
  codeRaw: string,
  email?: string
): Promise<ActivateCodeResult> {
  const cleanCode = normalizeCodeForServer(codeRaw);
  if (!cleanCode || !isValidCodeFormat(cleanCode)) {
    const activationStatus: ActivateCodeStatus = 'invalid_format';
    return {
      success: false,
      activationStatus,
      errorCode: 'INVALID_FORMAT',
      friendlyCode: 'INVALID_FORMAT',
      message: 'Please enter a valid VIP activation code (e.g. MRS-1M-XXXX-XXXX-XXXX).',
      errorDetails: buildActivateCodeErrorDetails({ activationStatus }),
    };
  }

  const deviceId = getDeviceId();

  try {
    let redeemRes: any;
    try {
      redeemRes = await activatePass({ code: cleanCode, email });
    } catch (err: any) {
      if (err?.status === 404 && !err?.code) {
        redeemRes = await redeemCode(cleanCode);
      } else {
        throw err;
      }
    }

    if (redeemRes && redeemRes.expiresAt) {
      const duration: 1 | 2 | 6 | 12 =
        redeemRes.plan === '12m' || redeemRes.months === 12
          ? 12
          : redeemRes.plan === '6m' || redeemRes.months === 6
            ? 6
            : redeemRes.plan === '2m' || redeemRes.months === 2
              ? 2
              : 1;
      const plan = typeof redeemRes.plan === 'string' && redeemRes.plan ? redeemRes.plan : `${duration}m`;
      const planLabel = redeemRes.planLabel || `${duration} Month${duration > 1 ? 's' : ''}`;
      const activatedAt = redeemRes.activatedAt || new Date().toISOString();
      const expiresAt = redeemRes.expiresAt;
      const remainingSeconds = getRemainingTimestampSeconds(expiresAt);
      const daysRemaining =
        typeof redeemRes.daysRemaining === 'number' && Number.isFinite(redeemRes.daysRemaining)
          ? Math.max(0, Math.round(redeemRes.daysRemaining))
          : remainingSeconds > 0
            ? Math.ceil(remainingSeconds / 86400)
            : 0;
      const durationDays =
        typeof redeemRes.durationDays === 'number' && Number.isFinite(redeemRes.durationDays)
          ? redeemRes.durationDays
          : duration * 30;
      const newState: AdFreeState = {
        isActive: true,
        isAdFree: true,
        code: cleanCode,
        deviceId,
        activatedAt,
        expiryDate: expiresAt,
        durationMonths: duration,
      };
      localStorage.setItem(ENTITLEMENT_STORAGE_KEYS.adFree, JSON.stringify(newState));
      setVipCookieAndRuntimeFlag(expiresAt);
      const isExtended = Boolean(redeemRes.extended);
      const expiryFormatted = new Date(expiresAt).toLocaleDateString();
      const devicesList: RegisteredDeviceInfo[] | undefined = Array.isArray(redeemRes.devices)
        ? redeemRes.devices
        : undefined;
      return {
        success: true,
        activationStatus: isExtended ? 'extended' : 'activated',
        extended: isExtended,
        plan,
        planLabel,
        durationMonths: duration,
        durationDays,
        activatedAt,
        expiresAt,
        expiresAtFormatted: expiryFormatted,
        daysRemaining,
        email: redeemRes.email || email?.trim() || undefined,
        deviceLimit: typeof redeemRes.deviceLimit === 'number' ? redeemRes.deviceLimit : undefined,
        devicesCount: devicesList ? devicesList.length : undefined,
        devices: devicesList,
        message: isExtended
          ? `VIP plan extended (${planLabel}). New expiry: ${expiryFormatted}.`
          : `VIP mode activated (${planLabel}). Expires on ${expiryFormatted}.`,
        state: newState,
      };
    }

    const activationStatus: ActivateCodeStatus = 'error';
    return {
      success: false,
      activationStatus,
      errorCode: 'INVALID_RESPONSE',
      message: 'Server did not return a valid VIP entitlement.',
      errorDetails: buildActivateCodeErrorDetails({ activationStatus }),
    };
  } catch (err: any) {
    const message = err?.message || 'Invalid, revoked, expired, or already redeemed activation code.';
    const errorCode = err?.code;
    const friendlyCode = err?.friendlyCode;
    const status = err?.status;
    const activationStatus = mapErrorCodeToActivationStatus(errorCode || friendlyCode, status);
    const retryAfterSeconds =
      typeof err?.retryAfterSeconds === 'number' && Number.isFinite(err.retryAfterSeconds)
        ? err.retryAfterSeconds
        : extractRetryAfterSeconds(message);
    const expiredAt = typeof err?.expiredAt === 'string' && err.expiredAt ? err.expiredAt : undefined;
    const expiredAtFormatted = formatOptionalDate(expiredAt);
    const deviceLimit = typeof err?.deviceLimit === 'number' ? err.deviceLimit : undefined;
    const devicesCount = typeof err?.devicesCount === 'number' ? err.devicesCount : undefined;
    const plan = typeof err?.plan === 'string' && err.plan ? err.plan : undefined;
    const planLabel = typeof err?.planLabel === 'string' && err.planLabel ? err.planLabel : undefined;

    return {
      success: false,
      activationStatus,
      errorCode,
      friendlyCode,
      status,
      fields: err?.fields || null,
      retryAfterSeconds,
      deviceLimit,
      devicesCount,
      expiredAt,
      expiredAtFormatted,
      plan,
      planLabel,
      message,
      errorDetails: buildActivateCodeErrorDetails({
        activationStatus,
        status,
        retryAfterSeconds,
        deviceLimit,
        devicesCount,
        expiredAt,
        expiredAtFormatted,
        plan,
        planLabel,
      }),
    };
  }
}
