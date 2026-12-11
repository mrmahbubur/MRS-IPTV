export type WatchPartyRewardType = '1_WEEK_VIP' | '1_MONTH_VIP';

/**
 * Computes Watch-Party referral bonus days awarded to a referrer
 * when a referred friend activates a paid VIP plan.
 * 1M/2M -> 7 days, 6M Tournament -> 10 days, 12M Season -> 14 days.
 */
export function resolveWatchPartyReferralBonusDays(packageMonths: number): number {
  const months = Number(packageMonths);
  if (!Number.isFinite(months) || months <= 0) return 7;
  if (months >= 12) return 14;
  if (months >= 6) return 10;
  return 7;
}

export function resolveWatchPartyRewardType(durationDays: number): WatchPartyRewardType {
  return durationDays >= 14 ? '1_MONTH_VIP' : '1_WEEK_VIP';
}

export function formatWatchPartyBonusReason(
  purchaserDeviceId: string,
  packageMonths: number,
  bonusDays: number
): string {
  const shortDev = String(purchaserDeviceId || 'device').slice(0, 14);
  if (packageMonths >= 12) {
    return `Watch-Party 12M Referral Bonus: Friend (${shortDev}...) joined 12M VIP (+${bonusDays} Days VIP)`;
  }
  if (packageMonths >= 6) {
    return `Watch-Party 6M Referral Bonus: Friend (${shortDev}...) joined 6M VIP (+${bonusDays} Days VIP)`;
  }
  return `Referred friend (Device ${shortDev}...) purchased VIP Pass (+${bonusDays} Days VIP)`;
}
