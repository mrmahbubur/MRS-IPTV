import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Tv2, Play, Crown, Sparkles, X, ShieldCheck, CheckCircle2, AlertCircle, Trophy } from 'lucide-react';
import { AdFreeState, Channel } from '../types';
import { getStoredAdFreeState } from '../lib/codes';
import { getInterstitialAdZone } from '../lib/adSystem';
import { useAdGate, detectClientVipState } from '../lib/useAdGate';
import { isMajorMatchChannel, getSportsMatchTeaser } from '../lib/channelVip';
import {
  DailyGateTrigger,
  DailyPassState,
  startDailyAdSession,
  completeDailyAdSession,
  claimDailyFailAllow,
  reportAdFunnelEvent,
  syncDailyStatus,
} from '../lib/dailyAdGate';
import { setLastConversionSource, trackGaEvent } from '../lib/analytics';

interface DailyAdGateModalProps {
  isOpen: boolean;
  trigger: DailyGateTrigger;
  adNumber: number;
  adsRequired: number;
  targetChannel: Channel | null;
  adFreeState?: AdFreeState;
  onUnlocked: (updatedDaily?: DailyPassState) => void;
  onCancel: () => void;
  onOpenVipModal: () => void;
  onRewardedGranted?: (state: AdFreeState) => void;
}

type ModalPhase = 'intro' | 'tap_to_open' | 'watching' | 'error' | 'unlocked';
type PreloadStatus = 'idle' | 'loading' | 'ready' | 'timed_out' | 'blocked' | 'skipped_save_data';

function isDataSaverActive(): boolean {
  if (typeof navigator === 'undefined') return false;
  try {
    const conn = (navigator as any).connection || (navigator as any).mozConnection || (navigator as any).webkitConnection;
    return Boolean(conn?.saveData);
  } catch {
    return false;
  }
}

export const DailyAdGateModal: React.FC<DailyAdGateModalProps> = ({
  isOpen,
  trigger,
  adNumber,
  adsRequired,
  targetChannel,
  adFreeState,
  onUnlocked,
  onCancel,
  onOpenVipModal,
  onRewardedGranted,
}) => {
  const { isFreeMode, isVipLocked, userTier, adConfig } = useAdGate();
  const clientVip = detectClientVipState();
  const rewardAvailable = Boolean(adConfig.monetag?.rewardedEnabled || adConfig.rewards?.anyRewardedAvailable);
  const preloadTimeoutMs = Math.max(1000, Number(adConfig.daily?.preloadTimeoutMs || 4000));

  const [phase, setPhase] = useState<ModalPhase>('intro');
  const [secondsLeft, setSecondsLeft] = useState<number>(10);
  const [totalSeconds, setTotalSeconds] = useState<number>(10);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [activeNonce, setActiveNonce] = useState<string | null>(null);
  const [pendingAdOpen, setPendingAdOpen] = useState<{ nonce: string; waitSecs: number; url: string } | null>(null);

  const intervalRef = useRef<number | null>(null);
  const shownTrackedRef = useRef<boolean>(false);
  const preloadStatusRef = useRef<PreloadStatus>('idle');
  const preloadPromiseRef = useRef<Promise<PreloadStatus> | null>(null);

  const clearCountdown = useCallback(() => {
    if (intervalRef.current !== null) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  // Reset cleanly whenever modal opens/closes or user upgrades to VIP mid-flow
  useEffect(() => {
    if (!isOpen) {
      clearCountdown();
      shownTrackedRef.current = false;
      preloadStatusRef.current = 'idle';
      preloadPromiseRef.current = null;
      setPhase('intro');
      setStatusMessage(null);
      setIsBusy(false);
      setActiveNonce(null);
      setPendingAdOpen(null);
      return;
    }

    if (
      !isFreeMode ||
      isVipLocked ||
      clientVip.isVip ||
      clientVip.isLocked ||
      adFreeState?.isActive ||
      userTier === 'vip' ||
      userTier === 'reward'
    ) {
      clearCountdown();
      onUnlocked();
      return;
    }

    if (!shownTrackedRef.current) {
      shownTrackedRef.current = true;
      reportAdFunnelEvent('gate_shown', 'none', targetChannel?.id, trigger);
    }

    // Idle preload of Monetag gate target (skip in Data-Saver mode, timeout at 4s)
    if (isDataSaverActive()) {
      preloadStatusRef.current = 'skipped_save_data';
      preloadPromiseRef.current = Promise.resolve('skipped_save_data');
      return;
    }

    let cancelled = false;
    const zone = getInterstitialAdZone();
    preloadStatusRef.current = 'loading';

    const runPreload = (): Promise<PreloadStatus> =>
      new Promise<PreloadStatus>((resolve) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timerId = window.setTimeout(() => {
          try {
            controller?.abort();
          } catch {}
          if (!cancelled) {
            preloadStatusRef.current = 'timed_out';
          }
          resolve('timed_out');
        }, preloadTimeoutMs);

        const finish = (status: PreloadStatus) => {
          window.clearTimeout(timerId);
          if (!cancelled) {
            preloadStatusRef.current = status;
          }
          resolve(status);
        };

        try {
          fetch(zone.url, {
            method: 'GET',
            mode: 'no-cors',
            cache: 'no-store',
            credentials: 'omit',
            signal: controller?.signal,
          })
            .then(() => finish('ready'))
            .catch(() => finish('blocked'));
        } catch {
          finish('blocked');
        }
      });

    const ric = (window as any).requestIdleCallback;
    if (typeof ric === 'function') {
      const idleId = ric(
        () => {
          if (!cancelled && !preloadPromiseRef.current) {
            preloadPromiseRef.current = runPreload();
          }
        },
        { timeout: 250 }
      );
      return () => {
        cancelled = true;
        try {
          (window as any).cancelIdleCallback?.(idleId);
        } catch {}
      };
    }

    const fallbackId = window.setTimeout(() => {
      if (!cancelled && !preloadPromiseRef.current) {
        preloadPromiseRef.current = runPreload();
      }
    }, 50);

    return () => {
      cancelled = true;
      window.clearTimeout(fallbackId);
    };
  }, [
    isOpen,
    isFreeMode,
    isVipLocked,
    clientVip.isVip,
    clientVip.isLocked,
    adFreeState?.isActive,
    userTier,
    preloadTimeoutMs,
    targetChannel?.id,
    trigger,
    onUnlocked,
    clearCountdown,
  ]);

  useEffect(() => () => clearCountdown(), [clearCountdown]);

  if (
    !isOpen ||
    !isFreeMode ||
    isVipLocked ||
    clientVip.isVip ||
    clientVip.isLocked ||
    adFreeState?.isActive ||
    userTier === 'vip' ||
    userTier === 'reward'
  ) {
    return null;
  }

  const finishWithPass = async (nonce: string) => {
    try {
      const updated = await completeDailyAdSession(nonce);
      reportAdFunnelEvent('ad_completed', 'daily', targetChannel?.id, trigger);
      reportAdFunnelEvent('continued_to_channel', 'daily', targetChannel?.id, trigger);
      trackGaEvent('daily_ad_completed', {
        trigger,
        ads_done: updated.adsDone,
        ads_required: updated.adsRequired,
      });
      setPhase('unlocked');
      setStatusMessage(
        updated.adsDone >= updated.adsRequired
          ? 'Thank you! Today’s free TV pass is active. Starting your channel...'
          : `Ad ${updated.adsDone} of ${updated.adsRequired} complete — enjoy uninterrupted TV!`
      );
      window.setTimeout(() => {
        onUnlocked(updated);
      }, 450);
    } catch (err: any) {
      if (err?.code === 'too_early') {
        setSecondsLeft(2);
        return;
      }
      setPhase('error');
      setStatusMessage(err?.message || 'Could not verify completion. Please try once more.');
    }
  };

  const handleFallbackAllowOnce = async (reason: string) => {
    reportAdFunnelEvent('blocked_failed', 'none', targetChannel?.id, reason);
    try {
      const granted = await claimDailyFailAllow(reason);
      reportAdFunnelEvent('continued_to_channel', 'daily', targetChannel?.id, reason);
      trackGaEvent('daily_ad_fallback_allow_once', { reason });
      setPhase('unlocked');
      setStatusMessage(granted.message);
      window.setTimeout(() => {
        onUnlocked(granted.state);
      }, 650);
    } catch (fallbackErr: any) {
      setPhase('error');
      setStatusMessage(
        fallbackErr?.message ||
          "We couldn't show the ad. Please allow ads to support us, watch a rewarded ad, or try VIP."
      );
    }
  };

  const startWatchCountdown = (nonce: string, waitSecs: number) => {
    setPendingAdOpen(null);
    setActiveNonce(nonce);
    setTotalSeconds(waitSecs);
    setSecondsLeft(waitSecs);
    setPhase('watching');
    clearCountdown();
    let remaining = waitSecs;
    intervalRef.current = window.setInterval(() => {
      remaining -= 1;
      setSecondsLeft(Math.max(0, remaining));
      if (remaining <= 0) {
        clearCountdown();
        finishWithPass(nonce);
      }
    }, 1000);
  };

  const handleStartDailyAd = async () => {
    if (isBusy || phase === 'watching') return;
    setIsBusy(true);
    setStatusMessage(null);

    try {
      // Wait at most preloadTimeoutMs (4s default) if an idle preload is still finishing
      if (preloadStatusRef.current === 'loading' && preloadPromiseRef.current) {
        await preloadPromiseRef.current;
      }
      if (preloadStatusRef.current === 'timed_out' || preloadStatusRef.current === 'blocked') {
        await handleFallbackAllowOnce(
          preloadStatusRef.current === 'timed_out' ? 'preload_timeout' : 'ad_blocked'
        );
        return;
      }

      const session = await startDailyAdSession(trigger);
      const waitSecs = Math.max(2, Math.ceil((session.minWatchMs || 10000) / 1000));
      setActiveNonce(session.nonce);
      setTotalSeconds(waitSecs);
      setSecondsLeft(waitSecs);
      reportAdFunnelEvent('ad_started', 'none', targetChannel?.id, trigger);

      // Open live Monetag gate zone in a new tab cleanly
      const zone = getInterstitialAdZone();
      let openedWin: Window | null = null;
      try {
        openedWin = window.open(zone.url, '_blank', 'noopener,noreferrer');
      } catch {
        openedWin = null;
      }
      if (!openedWin) {
        // Async fetch before window.open can trigger browser popup guard — provide direct native anchor link
        setPendingAdOpen({ nonce: session.nonce, waitSecs, url: zone.url });
        setPhase('tap_to_open');
        return;
      }

      startWatchCountdown(session.nonce, waitSecs);
    } catch (err: any) {
      if (err?.code === 'already_unlocked' || err?.code === 'already_vip' || err?.code === 'second_ad_cooldown') {
        const refreshed = await syncDailyStatus();
        onUnlocked(refreshed);
        return;
      }
      if (err?.code === 'device_revoked') {
        setPhase('error');
        setStatusMessage(err?.message || 'Ad access for this device has been revoked due to policy limits.');
        return;
      }
      await handleFallbackAllowOnce(err?.code || 'start_failed');
    } finally {
      setIsBusy(false);
    }
  };

  const handleWatchRewardedVip = async () => {
    if (isBusy) return;
    const rewardApi = (window as any).MRS_REWARD_ADS;
    if (!rewardApi || typeof rewardApi.startAndWatch !== 'function') {
      setPhase('error');
      setStatusMessage('Rewarded 1-hour VIP player is temporarily unavailable.');
      return;
    }
    const source = setLastConversionSource('daily_gate');
    trackGaEvent('reward_vip_started', { source });
    setIsBusy(true);
    setStatusMessage(null);
    clearCountdown();
    try {
      await rewardApi.startAndWatch();
      setLastConversionSource(source);
      trackGaEvent('reward_vip_unlocked', { source });
      reportAdFunnelEvent('reward_claimed', 'reward', targetChannel?.id, 'from_daily_gate');
      reportAdFunnelEvent('continued_to_channel', 'reward', targetChannel?.id, 'from_daily_gate');
      onRewardedGranted?.(getStoredAdFreeState());
      const updated = await syncDailyStatus();
      onUnlocked(updated);
    } catch (err: any) {
      trackGaEvent('reward_vip_aborted', { source });
      setStatusMessage(err?.message || 'Rewarded ad closed before completion.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleCloseEarly = () => {
    clearCountdown();
    if (phase === 'watching' && activeNonce) {
      reportAdFunnelEvent('closed_early', 'none', targetChannel?.id, 'user_closed');
    } else {
      reportAdFunnelEvent('left_at_gate', 'none', targetChannel?.id, 'user_dismissed');
    }
    onCancel();
  };

  const progressPct = totalSeconds > 0
    ? Math.min(100, Math.max(0, Math.round(((totalSeconds - secondsLeft) / totalSeconds) * 100)))
    : 0;
  const stepLabel = adsRequired === 2 ? `Ad ${Math.min(adNumber, 2)} of 2` : 'Ad 1 of 1';
  const isTargetSportsMatch = Boolean(targetChannel && isMajorMatchChannel(targetChannel));
  const targetMatchTeaser = targetChannel ? getSportsMatchTeaser(targetChannel) : null;

  return (
    <div
      data-mrs-ad-gate="1"
      className="fixed inset-0 z-[135] flex items-center justify-center p-4 bg-[#050816]/85 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="daily-gate-title"
    >
      <div className="relative w-full max-w-md rounded-2xl bg-[#0C1228] border border-white/15 shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden text-white">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3 border-b border-white/10">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11px] font-medium text-sky-300">
              <Tv2 className="w-4 h-4 shrink-0" />
              <span>{stepLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-300">Ad, about 10-15 seconds</span>
            </div>
            <h2 id="daily-gate-title" className="mt-1 text-lg font-bold tracking-tight text-white">
              {targetChannel ? `Watch ${targetChannel.name} Free` : 'Unlock Free Live TV'}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleCloseEarly}
            aria-label="Close ad check"
            className="min-w-[44px] min-h-[44px] -mt-1 -mr-2 flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {phase === 'watching' ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-[#070B1A] border border-amber-400/30 p-5 text-center space-y-2.5">
                <p className="text-xs font-semibold text-amber-300">
                  {stepLabel} · Ad, about 10-15 seconds
                </p>
                <div className="text-4xl font-black text-sky-400 font-mono tabular-nums">
                  {secondsLeft}s
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Keep this page open while the ad finishes to unlock today&apos;s free TV pass until 4:00 AM.
                </p>
                <div
                  className="w-full h-2 rounded-full bg-white/10 overflow-hidden mt-2"
                  role="progressbar"
                  aria-valuenow={progressPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="h-full bg-sky-400 transition-all duration-500"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={handleCloseEarly}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-slate-300 cursor-pointer transition-colors"
              >
                Leave Gate (No Pass Unlocked)
              </button>
            </div>
          ) : phase === 'tap_to_open' && pendingAdOpen ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-[#070B1A] border border-sky-400/35 p-5 text-center space-y-3">
                <p className="text-xs font-semibold text-sky-300">
                  {stepLabel} · Ad, about 10-15 seconds
                </p>
                <p className="text-xs text-slate-200 leading-relaxed">
                  Tap below to open the short partner ad in a new tab. Once it opens, return here while the timer unlocks today&apos;s free TV until 4:00 AM.
                </p>
                <a
                  href={pendingAdOpen.url}
                  target="_blank"
                  rel="nofollow noopener noreferrer"
                  data-ad-link="true"
                  onClick={() => startWatchCountdown(pendingAdOpen.nonce, pendingAdOpen.waitSecs)}
                  className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <Play className="w-4 h-4 fill-current shrink-0" />
                  <span>Open Short Ad ({stepLabel})</span>
                </a>
              </div>
              <button
                type="button"
                onClick={handleCloseEarly}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-slate-300 cursor-pointer transition-colors"
              >
                Not now
              </button>
            </div>
          ) : phase === 'unlocked' ? (
            <div className="rounded-xl bg-emerald-500/10 border border-emerald-400/35 p-5 text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
              <p className="text-sm font-bold text-white">{statusMessage || 'Unlocked!'}</p>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <p className="text-sm text-slate-200 leading-relaxed">
                  Watch one short ad to unlock today&apos;s free TV. Ads keep M R S TV free.
                </p>
                <p className="text-xs text-slate-400">
                  {adsRequired === 1
                    ? 'Ad 1 of 1 · Unlocks free live channels until 4:00 AM.'
                    : adNumber === 1
                      ? 'Ad 1 of 2 · Unlocks viewing right away until 4:00 AM.'
                      : 'Ad 2 of 2 · Completes today’s free TV pass until 4:00 AM.'}
                </p>
                {((adConfig.daily?.peakMatchWindowActive && adConfig.daily?.peakMatchAutoOneAd) ||
                  adConfig.daily?.dropOffAutoGuardActive ||
                  adConfig.daily?.autoSnappedToOneAd) && (
                  <p
                    data-peak-match-gate-note="1"
                    className="text-[11px] text-emerald-300/95 font-medium"
                  >
                    {adConfig.daily?.autoSnappedToOneAd
                      ? isTargetSportsMatch
                        ? 'Peak match auto-snap: 1 quick ad unlocks today’s live match stream instead of 2.'
                        : 'Auto-guard snapped today’s unlock from 2 ads to 1 quick ad.'
                      : adConfig.daily?.dropOffAutoGuardActive
                        ? isTargetSportsMatch
                          ? 'Match drop-off guard: holding today’s unlock at 1 quick ad.'
                          : 'Drop-off protection active: keeping today’s unlock at 1 quick ad.'
                        : isTargetSportsMatch
                          ? 'Peak match hours (18:00–00:59 BD): 1 quick ad unlocks live match viewing.'
                          : 'Peak match hours (18:00–00:59 BD): quick 1-ad unlock active.'}
                  </p>
                )}
              </div>

              {statusMessage && (
                <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-400/35 text-xs text-amber-200">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>{statusMessage}</span>
                </div>
              )}

              {(isTargetSportsMatch || adConfig.daily?.peakMatchWindowActive) && rewardAvailable && (
                <div
                  data-gate-match-highlight="1"
                  className="rounded-xl bg-amber-500/10 border border-amber-400/35 p-3 flex items-start gap-2.5 text-xs"
                >
                  <Trophy className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="font-bold text-amber-200 flex flex-wrap items-center gap-1.5">
                      <span>
                        {targetMatchTeaser?.statusBadge ||
                          (adConfig.daily?.peakMatchWindowActive ? 'PEAK MATCH HOUR' : 'MATCH KICKOFF')}
                      </span>
                      {targetMatchTeaser?.matchTitle && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-white truncate">{targetMatchTeaser.matchTitle}</span>
                        </>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-300 mt-0.5 leading-snug">
                      Want uninterrupted match viewing? Tap below for 60 minutes of ad-free VIP, or unlock daily free TV.
                    </p>
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleStartDailyAd}
                  className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                >
                  <Play className="w-4 h-4 fill-current shrink-0" />
                  <span>
                    {isBusy
                      ? 'Preparing Short Ad...'
                      : `Watch Ad (${stepLabel}) · Free Until 4:00 AM`}
                  </span>
                </button>

                {rewardAvailable && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={handleWatchRewardedVip}
                    className={`w-full min-h-[44px] px-4 py-2.5 rounded-xl border font-bold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60 ${
                      isTargetSportsMatch || adConfig.daily?.peakMatchWindowActive
                        ? 'bg-amber-500/25 hover:bg-amber-500/35 border-amber-400/70 text-amber-100'
                        : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/45 text-amber-200'
                    }`}
                  >
                    <Sparkles className="w-4 h-4 text-amber-300 shrink-0" />
                    <span>Watch an ad, get 1 hour VIP (free)</span>
                    {(isTargetSportsMatch || adConfig.daily?.peakMatchWindowActive) && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-400/20 text-[10px] font-mono text-amber-200">
                        {isTargetSportsMatch ? 'Match Ad-Free' : 'Peak 1h Ad-Free'}
                      </span>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    reportAdFunnelEvent('vip_clicked_from_gate', 'none', targetChannel?.id, trigger);
                    onCancel();
                    onOpenVipModal();
                  }}
                  className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 font-semibold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <Crown className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Go VIP · Zero Ads Forever</span>
                </button>
              </div>

              <div className="pt-2 border-t border-white/10 flex items-center justify-between text-[11px] text-slate-400">
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  Paid VIP members never see ads
                </span>
                <button
                  type="button"
                  onClick={handleCloseEarly}
                  className="text-slate-300 hover:text-white underline cursor-pointer py-1"
                >
                  Not now
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
