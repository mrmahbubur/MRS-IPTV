/**
 * Unified Reward & VIP Entitlement Helpers (TypeScript / React)
 * Consolidates reward-vs-paid-VIP detection and expired/revoked credential cleanup
 * across mrsVip.ts, codes.ts, adSystem.ts, and App.tsx, delegating to window.MRS_ENTITLEMENT
 * when ad-gate.js is loaded in the browser.
 */

export const ENTITLEMENT_STORAGE_KEYS = {
  entitlement: 'mrs_vip_entitlement',
  hint: 'mrs_vip_ads_hint',
  expiredNotice: 'mrs_ads_expired_notice',
  revoked: 'mrs_reward_revoked',
  justUnlocked: 'mrs_reward_just_unlocked',
  cooldownUntil: 'mrs_reward_cooldown_until',
  sponsorReward: 'mrs_sponsor_reward_state',
  dailyPass: 'mrs_daily_pass',
  adFree: 'shahintv_adfree_activation',
  expiryTipShown: 'mrs_1h_vip_expiry_tip_shown',
} as const;

export function isRejectedLegacyRewardCode(code: unknown): boolean {
  return String(code || '').trim().toUpperCase() === 'SPONSOR_REWARD_VIP';
}

export function isReferralRewardCode(code: unknown): boolean {
  const upper = String(code || '').trim().toUpperCase();
  return (
    upper.startsWith('REFERRAL_') ||
    upper.startsWith('REF-WELCOME-') ||
    upper.startsWith('CAMELLIA-REWARD-')
  );
}

export function isRewardAdFreeCode(code: unknown): boolean {
  const upper = String(code || '').trim().toUpperCase();
  return (
    !upper ||
    upper === 'REWARD_1H_VIP' ||
    upper === 'SPONSOR_REWARD_1H' ||
    upper === 'SPONSOR_REWARD_ACTIVE' ||
    upper === 'SPONSOR_REWARD_VIP' ||
    upper.startsWith('MONETAG_REWARD_')
  );
}

export function isRewardEntitlementRecord(parsed: any): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const kind = String(parsed.kind || '').trim().toLowerCase();
  const plan = String(parsed.plan || '').trim().toLowerCase();
  return (
    kind === 'reward' ||
    kind === 'sponsor_reward' ||
    plan === 'reward1h' ||
    plan === 'sponsor_reward'
  );
}

export function isSponsorOrTempRewardRecord(parsed: any): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (isRewardEntitlementRecord(parsed)) return true;
  const code = String(parsed.code || '').trim().toUpperCase();
  return (
    code === 'REWARD_1H_VIP' ||
    code === 'SPONSOR_REWARD_1H' ||
    code === 'SPONSOR_REWARD_ACTIVE' ||
    code.startsWith('MONETAG_REWARD_') ||
    code.startsWith('CAMELLIA-REWARD-') ||
    code.startsWith('REFERRAL_') ||
    code.startsWith('REF-WELCOME-')
  );
}

export function isPaidVipEntitlementRecord(parsed: any, nowMs = Date.now()): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  if (isRewardEntitlementRecord(parsed)) return false;
  if (parsed.active === false || parsed.revoked === true) return false;
  const status = String(parsed.status || '').trim().toLowerCase();
  if (status === 'revoked' || status === 'expired') return false;
  if (typeof parsed.token !== 'string' || !parsed.token.trim()) return false;
  if (parsed.expiresAt) {
    const expMs = Date.parse(parsed.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) return false;
  }
  return parsed.kind === 'vip' || Boolean(parsed.plan);
}

export function clearVipCookieAndRuntimeFlag(): void {
  try {
    if (typeof document !== 'undefined') {
      document.cookie = 'mrs_vip_active=0; max-age=0; path=/; SameSite=Lax';
    }
    if (typeof window !== 'undefined') {
      (window as any).__MRS_IS_VIP = false;
    }
  } catch {
    // ignore storage/cookie errors
  }
}

export function setVipCookieAndRuntimeFlag(expiresAt?: string): void {
  try {
    if (typeof document !== 'undefined') {
      let maxAgeSec = 2592000;
      if (expiresAt) {
        const expMs = Date.parse(expiresAt);
        if (!Number.isNaN(expMs) && expMs > Date.now()) {
          maxAgeSec = Math.max(3600, Math.min(Math.round((expMs - Date.now()) / 1000), 31536000));
        }
      }
      document.cookie = `mrs_vip_active=1; max-age=${maxAgeSec}; path=/; SameSite=Lax`;
    }
    if (typeof window !== 'undefined') {
      (window as any).__MRS_IS_VIP = true;
    }
  } catch {
    // ignore storage/cookie errors
  }
}

export interface CleanupRewardArtifactsResult {
  cleanedCount: number;
  expiredTemp1hVip: boolean;
  expiredAdFreePass: boolean;
  deviceRevoked: boolean;
}

function safeLsGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeLsRemove(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

/**
 * Inspects and purges expired, malformed, or revoked reward credentials from localStorage
 * while preserving valid, unexpired paid VIP passes and referral passes.
 */
export function cleanupExpiredOrRevokedRewardArtifacts(options: {
  nowMs?: number;
  markFirstTime1hExpiryTip?: boolean;
} = {}): CleanupRewardArtifactsResult {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const deviceRevoked = safeLsGet(ENTITLEMENT_STORAGE_KEYS.revoked) === '1';

  let cleanedCount = 0;
  let expiredTemp1hVip = false;
  let expiredAdFreePass = false;

  // Inspect legacy shahintv_adfree_activation before/during cleanup so UI can detect expired 1h passes cleanly
  const rawAfBefore = safeLsGet(ENTITLEMENT_STORAGE_KEYS.adFree);
  if (rawAfBefore) {
    try {
      const af = JSON.parse(rawAfBefore);
      const afCode = String(af?.code || '').trim().toUpperCase();
      const afStatus = String(af?.status || af?.rewardStatus || '').trim().toLowerCase();
      const afExpMs = af?.expiryDate ? Date.parse(af.expiryDate) : NaN;
      const isTimeExpired = !Number.isNaN(afExpMs) && afExpMs <= nowMs;
      const isTemp1h =
        isRewardAdFreeCode(afCode) ||
        afCode.startsWith('CAMELLIA-REWARD-') ||
        Number(af?.durationMonths) === 0;

      if (
        !af ||
        isRejectedLegacyRewardCode(afCode) ||
        (deviceRevoked && isRewardAdFreeCode(afCode)) ||
        afStatus === 'revoked' ||
        afStatus === 'expired' ||
        af?.revoked === true ||
        isTimeExpired
      ) {
        if (isTimeExpired && isTemp1h) {
          expiredTemp1hVip = true;
        }
        expiredAdFreePass = true;
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.adFree);
        cleanedCount += 1;
      }
    } catch {
      expiredAdFreePass = true;
      safeLsRemove(ENTITLEMENT_STORAGE_KEYS.adFree);
      cleanedCount += 1;
    }
  }

  // Inspect mrs_vip_entitlement before delegating so we know if a 1h reward entitlement just expired
  const rawEntBefore = safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement);
  if (rawEntBefore) {
    try {
      const ent = JSON.parse(rawEntBefore);
      if (isRewardEntitlementRecord(ent)) {
        const entExpMs = ent?.expiresAt ? Date.parse(ent.expiresAt) : NaN;
        if (!Number.isNaN(entExpMs) && entExpMs <= nowMs) {
          expiredTemp1hVip = true;
        }
      }
    } catch {
      // handled below
    }
  }

  // Delegate to ad-gate.js centralized cleaner if active in browser
  const sharedApi = typeof window !== 'undefined' ? (window as any).MRS_ENTITLEMENT : null;
  if (sharedApi && typeof sharedApi.cleanup === 'function') {
    const sharedCleaned = Number(sharedApi.cleanup() || 0);
    cleanedCount += sharedCleaned;
  } else {
    // Standalone fallback when ad-gate.js is absent (e.g. SSR or isolated module tests)
    if (deviceRevoked) {
      let hasValidPaidVip = false;
      if (rawEntBefore) {
        try {
          hasValidPaidVip = isPaidVipEntitlementRecord(JSON.parse(rawEntBefore), nowMs);
        } catch {
          hasValidPaidVip = false;
        }
      }
      if (!hasValidPaidVip) {
        if (safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement) !== null) cleanedCount += 1;
        if (safeLsGet(ENTITLEMENT_STORAGE_KEYS.hint) !== null) cleanedCount += 1;
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
        safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
        clearVipCookieAndRuntimeFlag();
      }
      for (const k of [
        ENTITLEMENT_STORAGE_KEYS.sponsorReward,
        ENTITLEMENT_STORAGE_KEYS.dailyPass,
        ENTITLEMENT_STORAGE_KEYS.justUnlocked,
      ]) {
        if (safeLsGet(k) !== null) {
          safeLsRemove(k);
          cleanedCount += 1;
        }
      }
    } else {
      if (rawEntBefore) {
        try {
          const ent = JSON.parse(rawEntBefore);
          if (!ent || typeof ent !== 'object') {
            safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
            cleanedCount += 1;
          } else if (isRewardEntitlementRecord(ent)) {
            const entStatus = String(ent.status || '').trim().toLowerCase();
            const entExpMs = ent.expiresAt ? Date.parse(ent.expiresAt) : NaN;
            if (
              ent.active === false ||
              ent.revoked === true ||
              entStatus === 'revoked' ||
              entStatus === 'expired' ||
              (!Number.isNaN(entExpMs) && entExpMs <= nowMs)
            ) {
              safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
              safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
              safeLsRemove(ENTITLEMENT_STORAGE_KEYS.justUnlocked);
              clearVipCookieAndRuntimeFlag();
              cleanedCount += 1;
            }
          }
        } catch {
          safeLsRemove(ENTITLEMENT_STORAGE_KEYS.entitlement);
          cleanedCount += 1;
        }
      }

      const rawHint = safeLsGet(ENTITLEMENT_STORAGE_KEYS.hint);
      if (rawHint && !safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement)) {
        try {
          const parsedHint = JSON.parse(rawHint);
          const hintMs = parsedHint?.expiresAt ? Date.parse(parsedHint.expiresAt) : NaN;
          if (!parsedHint || Number.isNaN(hintMs) || hintMs <= nowMs) {
            safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
            cleanedCount += 1;
          }
        } catch {
          safeLsRemove(ENTITLEMENT_STORAGE_KEYS.hint);
          cleanedCount += 1;
        }
      }

      const rawSponsor = safeLsGet(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
      if (rawSponsor) {
        try {
          const sr = JSON.parse(rawSponsor);
          const srStatus = String(sr?.status || '').trim().toLowerCase();
          const srExpRaw = sr?.expiresAt || sr?.expiryDate;
          const srExpMs = srExpRaw ? Date.parse(srExpRaw) : NaN;
          if (
            !sr ||
            isRejectedLegacyRewardCode(sr.code) ||
            sr.active === false ||
            sr.revoked === true ||
            srStatus === 'revoked' ||
            srStatus === 'expired' ||
            (!Number.isNaN(srExpMs) && srExpMs <= nowMs)
          ) {
            safeLsRemove(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
            cleanedCount += 1;
          }
        } catch {
          safeLsRemove(ENTITLEMENT_STORAGE_KEYS.sponsorReward);
          cleanedCount += 1;
        }
      }

      const rawDaily = safeLsGet(ENTITLEMENT_STORAGE_KEYS.dailyPass);
      if (rawDaily) {
        try {
          const daily = JSON.parse(rawDaily);
          const dailyExpRaw = daily?.expiresAt || daily?.dayEndAt;
          const dailyExpMs = dailyExpRaw ? Date.parse(dailyExpRaw) : NaN;
          if (!daily || (!Number.isNaN(dailyExpMs) && dailyExpMs <= nowMs)) {
            safeLsRemove(ENTITLEMENT_STORAGE_KEYS.dailyPass);
            cleanedCount += 1;
          }
        } catch {
          safeLsRemove(ENTITLEMENT_STORAGE_KEYS.dailyPass);
          cleanedCount += 1;
        }
      }

      const rawCooldown = safeLsGet(ENTITLEMENT_STORAGE_KEYS.cooldownUntil);
      if (rawCooldown) {
        const cdMs = Number.parseInt(rawCooldown, 10);
        if (Number.isNaN(cdMs) || cdMs <= nowMs) {
          safeLsRemove(ENTITLEMENT_STORAGE_KEYS.cooldownUntil);
          cleanedCount += 1;
        }
      }
    }
  }

  if (expiredAdFreePass && !safeLsGet(ENTITLEMENT_STORAGE_KEYS.entitlement)) {
    clearVipCookieAndRuntimeFlag();
  }

  if (options.markFirstTime1hExpiryTip && expiredTemp1hVip && typeof window !== 'undefined') {
    try {
      if (!localStorage.getItem(ENTITLEMENT_STORAGE_KEYS.expiryTipShown)) {
        localStorage.setItem(ENTITLEMENT_STORAGE_KEYS.expiryTipShown, '1');
        window.dispatchEvent(new CustomEvent('mrs_1h_vip_expired_first_time'));
      }
    } catch {
      // ignore
    }
  }

  return {
    cleanedCount,
    expiredTemp1hVip,
    expiredAdFreePass,
    deviceRevoked,
  };
}
