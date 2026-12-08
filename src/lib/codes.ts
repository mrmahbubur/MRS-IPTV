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

export interface ActivateCodeResult {
  success: boolean;
  activationStatus: ActivateCodeStatus;
  message: string;
  state?: AdFreeState;
  errorCode?: string;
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
  daysRemaining?: number;
  email?: string;
  deviceLimit?: number;
  devicesCount?: number;
  devices?: RegisteredDeviceInfo[];
}

function mapErrorCodeToActivationStatus(errorCode?: string, status?: number): ActivateCodeStatus {
  const normalized = String(errorCode || '').trim().toUpperCase();
  if (normalized === 'INVALID_FORMAT') return 'invalid_format';
  if (normalized === 'INVALID_CODE' || status === 404) return 'invalid_code';
  if (normalized === 'EXPIRED' || status === 410) return 'expired';
  if (normalized === 'REVOKED' || normalized === 'NOT_ACTIVE' || status === 403) return 'revoked';
  if (normalized === 'DEVICE_LIMIT' || normalized === 'DEVICE_MISMATCH') return 'device_limit';
  if (normalized === 'ALREADY_USED') return 'already_used';
  if (normalized === 'TOO_MANY_ATTEMPTS' || status === 429) return 'rate_limited';
  if (normalized === 'INVALID_EMAIL') return 'invalid_email';
  if (normalized === 'NETWORK') return 'network_error';
  return 'error';
}

function extractRetryAfterSeconds(message?: string): number | undefined {
  if (!message) return undefined;
  const match = String(message).match(/(\d+)\s*s\b/i);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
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
    return {
      success: false,
      activationStatus: 'invalid_format',
      errorCode: 'INVALID_FORMAT',
      message: 'Please enter a valid VIP activation code (e.g. MRS-1M-XXXX-XXXX-XXXX).',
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

    return {
      success: false,
      activationStatus: 'error',
      errorCode: 'INVALID_RESPONSE',
      message: 'Server did not return a valid VIP entitlement.',
    };
  } catch (err: any) {
    const message = err?.message || 'Invalid, revoked, expired, or already redeemed activation code.';
    const errorCode = err?.code;
    const status = err?.status;
    return {
      success: false,
      activationStatus: mapErrorCodeToActivationStatus(errorCode, status),
      errorCode,
      status,
      fields: err?.fields || null,
      retryAfterSeconds: extractRetryAfterSeconds(message),
      message,
    };
  }
}
