import React, { useEffect } from 'react';
import { Crown, Lock, Sparkles, Trophy, X, Radio } from 'lucide-react';
import { AdFreeState, Channel } from '../types';
import { useAdGate, detectClientVipState } from '../lib/useAdGate';
import { WatchAdVipButton } from './WatchAdVipButton';
import { trackGaEvent, type ConversionFunnelSource } from '../lib/analytics';
import { getSportsMatchTeaser, getRegionalTournamentHighlight } from '../lib/channelVip';

interface RewardVipPromptModalProps {
  isOpen: boolean;
  reason: 'vip_channel' | 'major_match_finished';
  channel: Channel | null;
  channels?: Channel[];
  adFreeState: AdFreeState;
  onClose: () => void;
  onRewardedGranted: (state: AdFreeState) => void;
  onOpenVipModal: (initialMonths?: 1 | 2 | 6 | 12, source?: ConversionFunnelSource) => void;
}

export const RewardVipPromptModal: React.FC<RewardVipPromptModalProps> = ({
  isOpen,
  reason,
  channel,
  channels,
  adFreeState,
  onClose,
  onRewardedGranted,
  onOpenVipModal,
}) => {
  const { isFreeMode, isVipLocked, adConfig } = useAdGate();
  const clientVip = detectClientVipState();
  const effectiveVip = isVipLocked || clientVip.isVip || clientVip.isLocked || Boolean(adFreeState?.isActive);
  const isRewardAvailable = Boolean(
    adConfig.monetag?.rewardedEnabled || adConfig.rewards?.anyRewardedAvailable
  );
  const matchTeaser = getSportsMatchTeaser(channel);
  const tournamentHighlight = getRegionalTournamentHighlight(channels);
  const funnelSource: ConversionFunnelSource = reason === 'vip_channel' ? 'vip_lock' : 'post_match';

  useEffect(() => {
    if (!isOpen) return;
    trackGaEvent('reward_vip_prompt_shown', {
      trigger_reason: reason,
      source: funnelSource,
      channel_name: channel?.name || 'unknown',
      ...(matchTeaser.matchTitle ? { match_title: matchTeaser.matchTitle } : {}),
    });
  }, [isOpen, reason, funnelSource, channel?.name, matchTeaser.matchTitle]);

  if (!isOpen || !isFreeMode || effectiveVip) return null;

  const isLockedChannel = reason === 'vip_channel';

  return (
    <div
      className="fixed inset-0 z-[136] flex items-center justify-center p-4 bg-[#050816]/85 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reward-vip-prompt-title"
    >
      <div className="relative w-full max-w-md rounded-2xl bg-[#0C1228] border border-amber-400/45 shadow-[0_24px_70px_rgba(0,0,0,0.9)] overflow-hidden text-white">
        <div className="p-5 sm:p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-amber-500/15 border border-amber-400/45 flex items-center justify-center shrink-0">
                {isLockedChannel ? (
                  <Lock className="w-5 h-5 text-amber-400" />
                ) : (
                  <Trophy className="w-5 h-5 text-amber-400" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-[10px] font-mono uppercase tracking-wider text-amber-300 font-bold">
                  {isLockedChannel
                    ? matchTeaser.isLiveSports
                      ? 'Live Sports VIP Access'
                      : 'VIP Channel Access'
                    : 'Post-Match Free VIP Offer'}
                </p>
                <h2 id="reward-vip-prompt-title" className="text-base sm:text-lg font-black text-white truncate">
                  {isLockedChannel
                    ? channel?.name || 'VIP Broadcast Channel'
                    : 'Watch Ad-Free for 1 Hour'}
                </h2>
              </div>
            </div>

            <button
              type="button"
              aria-label="Close VIP prompt"
              onClick={onClose}
              className="w-9 h-9 rounded-lg flex items-center justify-center text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4 shrink-0" />
            </button>
          </div>

          {isLockedChannel && matchTeaser.isLiveSports && matchTeaser.matchTitle && (
            <div
              data-sports-lock-teaser="1"
              className="rounded-xl bg-gradient-to-r from-emerald-500/15 via-amber-500/10 to-sky-500/10 border border-emerald-400/35 px-3.5 py-2.5 space-y-1"
            >
              <div className="flex items-center justify-between gap-2 text-[10px] font-mono uppercase tracking-wider">
                <span className="inline-flex items-center gap-1.5 text-emerald-300 font-extrabold">
                  <Radio className="w-3 h-3 shrink-0" />
                  <span>{matchTeaser.statusBadge || 'LIVE MATCH'}</span>
                </span>
                {matchTeaser.venue && (
                  <span className="text-[#C9D1E0]/80 truncate">{matchTeaser.venue}</span>
                )}
              </div>
              <p className="text-xs sm:text-sm font-extrabold text-white leading-snug">
                {matchTeaser.matchTitle}
              </p>
            </div>
          )}

          <p className="text-xs sm:text-sm text-[#C9D1E0] leading-relaxed">
            {isLockedChannel
              ? `Unlock ${channel?.name || 'this VIP channel'} and remove all ads for 60 minutes by watching one short rewarded ad, or upgrade with a discounted 6M or 12M seasonal VIP pass.`
              : `Hope you enjoyed ${channel?.name || 'the match'}! Watch one short rewarded ad to unlock 1 hour of zero-ad VIP streaming for your next broadcast.`}
          </p>

          <div
            data-reward-tournament-bundle="1"
            className="rounded-xl bg-white/[0.04] border border-amber-400/25 p-3 space-y-1.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" />
                <span className="font-bold text-white truncate">
                  {tournamentHighlight
                    ? `${tournamentHighlight.tournamentName}${tournamentHighlight.isMajorFinal ? ' · Finals Bundle' : ' Season'}`
                    : 'Multi-Month Tournament & Season VIP'}
                </span>
              </div>
              <span className="text-[10px] font-mono font-bold text-amber-300 shrink-0">
                Save 50–100 TK
              </span>
            </div>
            <p className="text-[11px] text-[#C9D1E0]">
              6M Tournament Pass saves <strong className="text-emerald-300">50 TK</strong> (610 TK / $6) · 12M Full-Season saves{' '}
              <strong className="text-amber-300">100 TK</strong> (1220 TK / $12).
            </p>
          </div>

          <div className="space-y-2.5 pt-1">
            {isRewardAvailable && (
              <WatchAdVipButton
                variant="hero"
                className="w-full"
                trackingSource={funnelSource}
                adFreeState={adFreeState}
                onRewardedGranted={(newState) => {
                  onRewardedGranted(newState);
                }}
              />
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenVipModal(6, funnelSource);
                }}
                className="mrs-free-upsell w-full min-h-[44px] px-3 py-2.5 rounded-xl btn-premium-primary text-white font-extrabold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span>6M VIP · Save 50 TK</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenVipModal(12, funnelSource);
                }}
                className="mrs-free-upsell w-full min-h-[44px] px-3 py-2.5 rounded-xl btn-premium-gold text-white font-extrabold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Trophy className="w-3.5 h-3.5 text-amber-200 shrink-0" />
                <span>12M Season · -100 TK</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="w-full min-h-[38px] py-2 rounded-lg text-xs font-semibold text-[#C9D1E0] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
            >
              Maybe later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
