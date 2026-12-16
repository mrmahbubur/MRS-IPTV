import React, { useState, useEffect, Suspense, useMemo, useCallback, useRef } from 'react';
import { RefreshCw, Radio, X, Maximize, SkipBack, SkipForward, Tv, Crown } from 'lucide-react';
import { Analytics } from '@vercel/analytics/react';
import { Channel } from './types';

declare global {
  interface Window {
    programmaticBack?: boolean;
  }
}
import { lazy } from 'react';
import { Sidebar } from './components/Sidebar';
import { BottomNav } from './components/BottomNav';
import { TopHeader } from './components/TopHeader';
import { Home } from './components/Home';
import { PremiumModal, type PremiumModalTab } from './components/PremiumModal';
import { ReferralModal } from './components/ReferralModal';
import { RewardedAdInterstitial } from './components/RewardedAdInterstitial';
import { RewardVipPromptModal } from './components/RewardVipPromptModal';
import { MonetagAdManager } from './components/MonetagAdManager';
import { WatchAdVipButton } from './components/WatchAdVipButton';
import { AiCopilotView } from './components/AiCopilotView';
import { AiAssistantModal } from './components/AiAssistantModal';
import { M3uManagerModal } from './components/M3uManagerModal';
import { CamelliaAutoDevModal } from './components/CamelliaAutoDevModal';
import { MonthlyReportModal } from './components/MonthlyReportModal';
import { AccountSupportModal } from './components/AccountSupportModal';
import { LegalPolicyModal } from './components/LegalPolicyModal';
import { getStoredAdFreeState, getDeviceId, parseVipDeepLink } from './lib/codes';
import { 
  configure as configureMrsVip, 
  getLastOrderId,
  refreshEntitlement, 
  syncPendingOrderVip,
  getCachedEntitlement,
  stripVipDeepLinkFromUrl,
} from './lib/mrsVip';
import {
  cleanupExpiredOrRevokedRewardArtifacts,
  consumeRewardJustUnlockedFlag,
  getPaidVipRenewalReminderState,
  VIP_RENEWAL_REMINDER_DISMISSED_KEY,
} from './lib/rewardEntitlement';
import { handleIncomingReferral, sendReferralHeartbeat, syncReferralVipReward } from './lib/referral';
import { AdFreeState } from './types';
import { applyEPGToChannels } from './lib/epg';
import { useSpatialNavigation } from './useSpatialNavigation';
import { normalizeChannelsList } from './lib/channelCategorizer';
import { shouldAutoOpenAndroidTvMode, setTvModeExited, isAndroidTvDevice, isMobileDevice } from './lib/screenDimensions';
import { setBackendDetectedCountry } from './lib/geoChannelNumbering';
import { useRemoteConfig } from './hooks/useRemoteConfig';
import { useBroadcastTheme } from './lib/themeSystem';
import { useAdGate, isClientVipActive } from './lib/useAdGate';
import { DailyAdGateModal } from './components/DailyAdGateModal';
import {
  useDailyAdGate,
  evaluateDailyGateNeed,
  buildAuthAndDailyHeaders,
  getDailyTokenHeader,
  DailyGateTrigger,
  DailyPassState,
} from './lib/dailyAdGate';
import {
  trackGaEvent,
  trackGaPageView,
  trackVipOrderCompleted,
  getLastConversionSource,
  setLastConversionSource,
  type ConversionFunnelSource,
} from './lib/analytics';
import {
  canPromptRewardedVipOnEvent,
  clearRewardChannelSwitchCount,
  getRewardChannelSwitchCount,
  getSportsChannelSwitchCount,
  getSportsMatchTeaser,
  isMajorMatchChannel,
  isVipChannel,
  recordRewardChannelSwitch,
  recordSportsChannelSwitch,
} from './lib/channelVip';

const DEFAULT_APP_TITLE = 'Watch Live Sports & TV Channels Online Free | M R S IPTV';
const DEFAULT_APP_DESCRIPTION =
  'Watch live sports, World Cup matches and TV channels online with M R S IPTV. Fast HD streaming on mobile, PC and Smart TV, no signup.';


const VideoPlayer = lazy(() => import('./components/VideoPlayer'));
const SmartTvPlayer = lazy(() => import('./components/SmartTvPlayer'));
const MinimalTvPlayer = lazy(() => import('./components/MinimalTvPlayer'));
const AndroidTvVipGate = lazy(() => import('./components/AndroidTvVipGate').then((m) => ({ default: m.AndroidTvVipGate })));

export default function App() {
  useSpatialNavigation();
  useBroadcastTheme();
  const remoteConfig = useRemoteConfig();
  const {
    isFreeMode,
    userTier,
    expiredNotice,
    dismissExpiredNotice,
    rewardExpiredNotice,
    dismissRewardExpiredNotice,
    adConfig,
  } = useAdGate();
  const { dailyStatus, refreshDailyStatus } = useDailyAdGate();
  const [channels, setChannels] = useState<Channel[]>(() => {
    try {
      const cached = localStorage.getItem('shahintv_channels_cache');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          const verifiedOnly = parsed.filter((c: any) => c?.liveVerified === true);
          if (verifiedOnly.length > 0) {
            const hasToken = isClientVipActive() || Boolean(getDailyTokenHeader());
            const sanitized = hasToken
              ? verifiedOnly
              : verifiedOnly.map((c: any) => ({ ...c, m3u8Url: '', url: '', mirrors: [], locked: true }));
            return normalizeChannelsList(sanitized);
          }
        }
      }
    } catch (e) {}
    return [];
  });

  const [performanceData, setPerformanceData] = useState<Record<string, { status: 'live' | 'offline'; latency: number; lastChecked: number }>>(() => {
    try {
      const stored = localStorage.getItem('shahintv_performance');
      return stored ? JSON.parse(stored) : {};
    } catch (e) {
      return {};
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('shahintv_performance', JSON.stringify(performanceData));
    } catch (e) {
      console.warn("Failed to write performance to localStorage", e);
    }
  }, [performanceData]);

  const markChannelOffline = useCallback((channelId: string) => {
    setPerformanceData(prev => ({
      ...prev,
      [channelId]: { status: 'offline', latency: 9999, lastChecked: Date.now() }
    }));
  }, []);

  const sortedChannels = useMemo(() => {
    // Preserve the exact backend location-based system list order
    if (!performanceData || Object.keys(performanceData).length === 0) {
      return channels;
    }
    const onlineOrUntested: Channel[] = [];
    const offline: Channel[] = [];
    for (const ch of channels) {
      if (performanceData[ch.id]?.status === 'offline') {
        offline.push(ch);
      } else {
        onlineOrUntested.push(ch);
      }
    }
    return [...onlineOrUntested, ...offline];
  }, [channels, performanceData]);

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedChannel, setSelectedChannel] = useState<Channel | null>(null);
  const [isAppPip, setIsAppPip] = useState(false);
  const [detectedLocation, setDetectedLocation] = useState<{ country: string; region: string | null; regionLabel: string } | null>(null);
  const [locationSource, setLocationSource] = useState<'network-estimate' | 'unavailable'>('unavailable');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeView, setActiveView] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location.hash === '#admin') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    if (shouldAutoOpenAndroidTvMode()) {
      return 'play-android-tv';
    }
    return 'home';
  });
  const [favorites, setFavorites] = useState<string[]>([]);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isAiModalOpen, setIsAiModalOpen] = useState(false);
  const [isM3uModalOpen, setIsM3uModalOpen] = useState(false);
  const [isCamelliaAutoDevOpen, setIsCamelliaAutoDevOpen] = useState(false);
  const [isMonthlyReportOpen, setIsMonthlyReportOpen] = useState(false);
  const [isAccountModalOpen, setIsAccountModalOpen] = useState(false);
  const [accountInitialTab, setAccountInitialTab] = useState<'account' | 'support'>('account');
  const [isLegalModalOpen, setIsLegalModalOpen] = useState(false);
  const [legalInitialTab, setLegalInitialTab] = useState<'terms' | 'dmca' | 'vip' | 'refund' | 'privacy' | 'security' | 'about'>('terms');
  const [sportsSwitchCount, setSportsSwitchCount] = useState<number>(() => getSportsChannelSwitchCount());

  const handleOpenAccountModal = useCallback((tab: 'account' | 'support' = 'account') => {
    setAccountInitialTab(tab);
    setIsAccountModalOpen(true);
  }, []);

  const handleOpenLegalModal = useCallback((tab: 'terms' | 'dmca' | 'vip' | 'refund' | 'privacy' | 'security' | 'about' = 'terms') => {
    setLegalInitialTab(tab);
    setIsLegalModalOpen(true);
  }, []);

  // Live Stream Watch History & Search History for AI Personalization Engine
  const [watchHistory, setWatchHistory] = useState<{ id?: string; name: string; category?: string; count?: number; watchedAt?: number }[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('shahintv_watch_history') || '[]');
    } catch {
      return [];
    }
  });

  const [searchHistory, setSearchHistory] = useState<(string | { query: string; searchedAt?: number })[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('shahintv_search_history') || '[]');
    } catch {
      return [];
    }
  });

  const addToWatchHistory = useCallback((channel: Channel) => {
    setWatchHistory(prev => {
      const existingIdx = prev.findIndex(item => (item.id && item.id === channel.id) || item.name.toLowerCase() === channel.name.toLowerCase());
      let updated;
      if (existingIdx >= 0) {
        updated = [...prev];
        updated[existingIdx] = {
          ...updated[existingIdx],
          count: (updated[existingIdx].count || 1) + 1,
          watchedAt: Date.now()
        };
      } else {
        updated = [{
          id: channel.id,
          name: channel.name,
          category: channel.category || 'General',
          count: 1,
          watchedAt: Date.now()
        }, ...prev];
      }
      const sliced = updated.slice(0, 50);
      try {
        localStorage.setItem('shahintv_watch_history', JSON.stringify(sliced));
      } catch (e) {}
      return sliced;
    });
  }, []);

  const addToSearchHistory = useCallback((query: string) => {
    const trimmed = query.trim();
    if (!trimmed || trimmed.length < 2) return;
    setSearchHistory(prev => {
      const filtered = prev.filter(item => {
        const qStr = typeof item === 'string' ? item : item.query;
        return qStr.toLowerCase() !== trimmed.toLowerCase();
      });
      const updated = [{ query: trimmed, searchedAt: Date.now() }, ...filtered].slice(0, 30);
      try {
        localStorage.setItem('shahintv_search_history', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });
  }, []);

  const clearWatchHistory = useCallback(() => {
    try {
      localStorage.removeItem('shahintv_watch_history');
    } catch (e) {}
    setWatchHistory([]);
  }, []);

  const clearSearchHistory = useCallback(() => {
    try {
      localStorage.removeItem('shahintv_search_history');
    } catch (e) {}
    setSearchHistory([]);
  }, []);

  // Friendly Daily Ad Gate & Optional Interstitial State
  const [isDailyGateOpen, setIsDailyGateOpen] = useState(false);
  const [dailyGateTargetChannel, setDailyGateTargetChannel] = useState<Channel | null>(null);
  const [dailyGateTrigger, setDailyGateTrigger] = useState<DailyGateTrigger>('first_play');
  const [dailyGateAdNumber, setDailyGateAdNumber] = useState(1);
  const [dailyGateAdsRequired, setDailyGateAdsRequired] = useState(1);
  const [isRewardedAdOpen, setIsRewardedAdOpen] = useState(false);
  const [rewardedAdTitle] = useState("Preparing Your Live Stream");
  const [pendingPlayAction, setPendingPlayAction] = useState<((resolvedChannel?: Channel) => void) | null>(null);

  const findMatchingChannel = useCallback((list: Channel[], target: Channel | null): Channel | undefined => {
    if (!target || !Array.isArray(list) || list.length === 0) return undefined;
    const byId = target.id ? list.find((c) => c.id === target.id) : undefined;
    if (byId) return byId;
    const targetName = String(target.name || '').toLowerCase().trim();
    if (!targetName) return undefined;
    return list.find((c) => String(c.name || '').toLowerCase().trim() === targetName);
  }, []);

  const handleDailyGateUnlocked = useCallback(async (_updatedDaily?: DailyPassState) => {
    const targetCh = dailyGateTargetChannel;
    const action = pendingPlayAction;
    setIsDailyGateOpen(false);
    setDailyGateTargetChannel(null);
    setPendingPlayAction(null);

    setCacheNotice('Thank you! Today’s free TV pass is active.');
    setTimeout(() => setCacheNotice(null), 4500);

    try {
      const refreshedList = await loadChannels(true);
      const matched = findMatchingChannel(refreshedList, targetCh) || targetCh || undefined;
      if (action) {
        action(matched);
      }
    } catch {
      if (action) {
        action(targetCh || undefined);
      }
    }
    refreshDailyStatus().catch(() => {});
  }, [pendingPlayAction, dailyGateTargetChannel, refreshDailyStatus, findMatchingChannel]);

  const handleDailyGateCancel = useCallback(() => {
    setIsDailyGateOpen(false);
    setDailyGateTargetChannel(null);
    setPendingPlayAction(null);
  }, []);

  const handleProceedAfterAd = useCallback(() => {
    setIsRewardedAdOpen(false);
    if (pendingPlayAction) {
      const action = pendingPlayAction;
      setPendingPlayAction(null);
      action();
    }
  }, [pendingPlayAction]);

  // Friendly Daily TV Ad Check (1 ad/day by default, configurable to 2; never interrupts VIP, 1h Reward VIP, or already-unlocked daily pass users)
  const triggerChannelAdCheckAndExecute = useCallback((channel: Channel, onSuccessPlay: (resolvedChannel?: Channel) => void) => {
    if (!isFreeMode) {
      onSuccessPlay(channel);
      return;
    }
    if (
      document.documentElement.dataset.mrsModalOpen === '1' ||
      isAccountModalOpen ||
      isLegalModalOpen
    ) {
      onSuccessPlay(channel);
      return;
    }
    const currentAdState = getStoredAdFreeState();
    if (currentAdState.isActive || currentAdState.isAdFree) {
      onSuccessPlay(channel);
      return;
    }

    const isChannelSwitch = Boolean(selectedChannel && selectedChannel.id !== channel.id);
    const gateCheck = evaluateDailyGateNeed(dailyStatus, { isChannelSwitch });
    if (gateCheck.needed) {
      setDailyGateTargetChannel(channel);
      setDailyGateTrigger(gateCheck.trigger);
      setDailyGateAdNumber(gateCheck.adNumber);
      setDailyGateAdsRequired(gateCheck.adsRequired);
      setPendingPlayAction(() => onSuccessPlay);
      setIsDailyGateOpen(true);
      return;
    }

    onSuccessPlay(channel);
  }, [dailyStatus, isFreeMode, isAccountModalOpen, isLegalModalOpen, selectedChannel]);

  useEffect(() => {
    try {
      localStorage.setItem('shahintv_active_view', activeView);
    } catch (e) {
      console.warn("Failed to save activeView to localStorage", e);
    }
    trackGaPageView('/' + (activeView || 'home'), `M R S IPTV - ${activeView || 'Home'}`);
  }, [activeView]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    let nextTitle = DEFAULT_APP_TITLE;
    let nextDescription = DEFAULT_APP_DESCRIPTION;

    if (selectedChannel) {
      try {
        localStorage.setItem('shahintv_last_played_channel_id', selectedChannel.id);
      } catch (e) {
        console.warn("Failed to save selectedChannel to localStorage", e);
      }
      const teaser = getSportsMatchTeaser(selectedChannel);
      const programText = teaser.matchTitle
        ? ` featuring ${teaser.matchTitle}`
        : selectedChannel.currentProgram && selectedChannel.currentProgram !== 'No Program Found'
          ? ` featuring ${selectedChannel.currentProgram}`
          : '';
      nextTitle = `Watch ${selectedChannel.name} Live Online | M R S IPTV`;
      nextDescription = `Watch ${selectedChannel.name} (${selectedChannel.category || 'Live TV'}) live online in HD on M R S IPTV${programText} across mobile, PC, and Smart TV.`;
    }

    document.title = nextTitle;
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) {
      metaDesc.setAttribute('content', nextDescription);
    }
  }, [selectedChannel]);

  const [backPressCount, setBackPressCount] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<number>(300); // 5 minutes default
  const [isAutoRefreshEnabled, setIsAutoRefreshEnabled] = useState<boolean>(true);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    // Global passive touch event listeners for enhanced touch scrolling on low-end mobile hardware
    const dummyPassive = () => {};
    const passiveOpts: AddEventListenerOptions = { passive: true };
    window.addEventListener('touchstart', dummyPassive, passiveOpts);
    window.addEventListener('touchmove', dummyPassive, passiveOpts);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('touchstart', dummyPassive);
      window.removeEventListener('touchmove', dummyPassive);
    };
  }, []);

  // Step-by-Step Back Navigation & Browser History Sync
  useEffect(() => {
    if (selectedChannel) {
      window.history.pushState({ screen: 'live-channel' }, '');
    }
  }, [selectedChannel?.id]);

  useEffect(() => {
    if (activeView !== 'home') {
      window.history.pushState({ screen: activeView }, '');
    }
  }, [activeView]);

  useEffect(() => {
    setSearchQuery('');
  }, [activeView]);

  useEffect(() => {
    if (searchQuery && searchQuery.trim().length >= 2) {
      const timer = setTimeout(() => {
        addToSearchHistory(searchQuery);
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [searchQuery, addToSearchHistory]);


  const loadChannels = async (isBackground = false): Promise<Channel[]> => {
    if (isBackground) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
      setError(null);
    }

    let resolvedList: Channel[] = [];
    try {
      const reqHeaders = buildAuthAndDailyHeaders();
      const [channelsRes, allChannelsRes] = await Promise.allSettled([
        fetch('/api/channels', { cache: 'no-store', headers: reqHeaders }),
        fetch('/api/all-channels', { cache: 'no-store', headers: reqHeaders })
      ]);

      let serverList: Channel[] = [];
      let serverConfirmedLiveOnly = false;

      if (channelsRes.status === 'fulfilled' && channelsRes.value.ok) {
        try {
          const geoPayload = await channelsRes.value.json();
          if (geoPayload?.liveOnly === true) {
            serverConfirmedLiveOnly = true;
          }
          if (geoPayload?.location) {
            setDetectedLocation(geoPayload.location);
            setLocationSource(geoPayload.locationSource === 'network-estimate' ? 'network-estimate' : 'unavailable');
            if (geoPayload.location.country) {
              setBackendDetectedCountry(geoPayload.location.country);
            }
          } else {
            setDetectedLocation(null);
            setLocationSource('unavailable');
          }
          if (Array.isArray(geoPayload?.channels)) {
            serverList = geoPayload.channels;
          }
        } catch {}
      }

      if (allChannelsRes.status === 'fulfilled' && allChannelsRes.value.ok && serverList.length === 0) {
        try {
          const data = await allChannelsRes.value.json();
          if (data?.health?.liveOnly === true) {
            serverConfirmedLiveOnly = true;
          }
          if (data?.detectedCountry) {
            setBackendDetectedCountry(data.detectedCountry);
          }
          if (data && Array.isArray(data.channels) && data.channels.length > 0) {
            serverList = data.channels;
          }
        } catch {}
      }

      if (serverList.length > 0 || serverConfirmedLiveOnly) {
        const uniqueMap = new Map<string, Channel>();

        serverList.forEach((ch: Channel) => {
          const key = ch.id || (ch.name.toLowerCase().trim() + '||' + (ch.m3u8Url || ''));
          if (!uniqueMap.has(key)) {
            uniqueMap.set(key, { ...ch, liveVerified: true });
          }
        });

        const fullList = normalizeChannelsList(Array.from(uniqueMap.values()));
        resolvedList = fullList;
        setChannels(fullList);
        try {
          if (fullList.length > 0) {
            localStorage.setItem('shahintv_channels_cache', JSON.stringify(fullList.slice(0, 1500)));
          } else {
            localStorage.removeItem('shahintv_channels_cache');
          }
        } catch {}

        // Apply EPG data where available without blocking channel availability
        if (fullList.length > 0) {
          try {
            const epgList = await applyEPGToChannels(fullList);
            resolvedList = epgList;
            setChannels(epgList);
          } catch {}
        }
      }
    } catch (err: any) {
      console.warn("Error fetching aggregated channels:", err);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
      setLastRefreshed(new Date());
    }
    return resolvedList;
  };

  const [cacheNotice, setCacheNotice] = useState<string | null>(null);

  const handleClearCache = async () => {
    try {
      localStorage.removeItem('shahintv_channels_cache');
      localStorage.removeItem('shahintv_epg_cache');
      setCacheNotice('Local cache cleared! Re-syncing live streams from server...');
      await loadChannels(false);
      setTimeout(() => setCacheNotice(null), 3500);
    } catch (e) {
      console.error('Failed to clear local cache:', e);
    }
  };

  useEffect(() => {
    // Instant background fetch on mount
    loadChannels(true);
  }, []);

  useEffect(() => {
    if (!isAutoRefreshEnabled || refreshIntervalSec <= 0) return;
    const interval = setInterval(() => {
      console.log("Auto-refreshing channels...");
      loadChannels(true);
    }, refreshIntervalSec * 1000);
    return () => clearInterval(interval);
  }, [isAutoRefreshEnabled, refreshIntervalSec]);

  const categories = useMemo(() => {
    const cats = new Map<string, Channel[]>();
    sortedChannels.forEach(c => {
      const catName = c.category?.toUpperCase() || 'GENERAL';
      if (!cats.has(catName)) {
        cats.set(catName, []);
      }
      cats.get(catName)!.push(c);
    });
    
    // Sort categories alphabetically
    const sortedCats = Array.from(cats.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    
    return sortedCats.map(([name, channels]) => ({ name, channels }));
  }, [sortedChannels]);

  const [adFreeState, setAdFreeState] = useState<AdFreeState>(() => getStoredAdFreeState());
  const [isPremiumModalOpen, setIsPremiumModalOpen] = useState(false);
  const [premiumInitialMonths, setPremiumInitialMonths] = useState<1 | 2 | 6 | 12>(1);
  const [premiumInitialTab, setPremiumInitialTab] = useState<PremiumModalTab>('packages');
  const [premiumInitialCode, setPremiumInitialCode] = useState('');
  const [premiumInitialEmail, setPremiumInitialEmail] = useState('');
  const [premiumUpgradeContext, setPremiumUpgradeContext] = useState<
    'reward_expired' | 'plan_expired' | 'renewal_reminder' | 'default'
  >('default');
  const [premiumUpgradeSource, setPremiumUpgradeSource] = useState<ConversionFunnelSource>('direct');
  const [dismissedRenewalExpiry, setDismissedRenewalExpiry] = useState<string | null>(() => {
    try {
      return typeof window !== 'undefined' ? localStorage.getItem(VIP_RENEWAL_REMINDER_DISMISSED_KEY) : null;
    } catch {
      return null;
    }
  });
  const renewalReminder = useMemo(
    () =>
      getPaidVipRenewalReminderState({
        adFreeState,
        cachedEntitlement: getCachedEntitlement(),
        userTier,
        dismissedExpiry: dismissedRenewalExpiry,
      }),
    [adFreeState, userTier, dismissedRenewalExpiry]
  );
  const dismissRenewalReminder = useCallback(() => {
    const exp = renewalReminder.expiryDate || adFreeState.expiryDate || '1';
    setDismissedRenewalExpiry(exp);
    try {
      localStorage.setItem(VIP_RENEWAL_REMINDER_DISMISSED_KEY, exp);
    } catch {}
  }, [renewalReminder.expiryDate, adFreeState.expiryDate]);

  const openVipModal = useCallback(
    (
      months: 1 | 2 | 6 | 12 = 1,
      context: 'reward_expired' | 'plan_expired' | 'renewal_reminder' | 'default' = 'default',
      source: ConversionFunnelSource = 'direct',
      tab: PremiumModalTab = 'packages',
      code?: string,
      email?: string
    ) => {
      const normalizedSource = setLastConversionSource(source);
      setPremiumInitialMonths(months);
      setPremiumInitialTab(tab);
      setPremiumInitialCode(typeof code === 'string' ? code : '');
      setPremiumInitialEmail(typeof email === 'string' ? email : '');
      setPremiumUpgradeContext(context);
      setPremiumUpgradeSource(normalizedSource);
      trackGaEvent('vip_modal_opened', {
        source: normalizedSource,
        months,
        upgrade_context: context,
        tab,
      });
      setIsPremiumModalOpen(true);
    },
    []
  );

  const handleClosePremiumModal = useCallback(() => {
    setIsPremiumModalOpen(false);
    setPremiumInitialCode('');
    setPremiumInitialEmail('');
    stripVipDeepLinkFromUrl();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const syncFromUrl = () => {
      const target = parseVipDeepLink(
        window.location.search,
        window.location.hash,
        window.location.pathname
      );
      if (!target.shouldOpen) return;
      openVipModal(
        target.months || 1,
        'default',
        'direct',
        target.tab,
        target.code,
        target.email
      );
    };

    const handleCustomOpenEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        tab?: PremiumModalTab;
        months?: 1 | 2 | 6 | 12;
        code?: string;
        email?: string;
        context?: 'reward_expired' | 'plan_expired' | 'renewal_reminder' | 'default';
        source?: ConversionFunnelSource;
      }>)?.detail;
      const resolvedTab: PremiumModalTab =
        detail?.tab || (detail?.code ? 'redeem' : 'packages');
      openVipModal(
        detail?.months || 1,
        detail?.context || 'default',
        detail?.source || 'direct',
        resolvedTab,
        detail?.code,
        detail?.email
      );
    };

    syncFromUrl();
    window.addEventListener('hashchange', syncFromUrl);
    window.addEventListener('popstate', syncFromUrl);
    window.addEventListener('mrs:open-vip-modal', handleCustomOpenEvent);
    return () => {
      window.removeEventListener('hashchange', syncFromUrl);
      window.removeEventListener('popstate', syncFromUrl);
      window.removeEventListener('mrs:open-vip-modal', handleCustomOpenEvent);
    };
  }, [openVipModal]);
  const [rewardPromptState, setRewardPromptState] = useState<{
    isOpen: boolean;
    reason: 'vip_channel' | 'major_match_finished';
    channel: Channel | null;
  }>({
    isOpen: false,
    reason: 'vip_channel',
    channel: null,
  });
  const confirmedPlaybackStartRef = useRef<{ channelId: string; startedAt: number } | null>(null);
  const promptedMatchIdsRef = useRef<Set<string>>(new Set());
  const rewardSwitchPromptShownRef = useRef<boolean>(false);
  const [switchUpgradeOffer, setSwitchUpgradeOffer] = useState<{
    channelName: string;
    isSports: boolean;
    cooldownMinutes: number;
    switchesExperienced: number;
  } | null>(null);
  const [isReferralModalOpen, setIsReferralModalOpen] = useState(false);

  // Honor public window.MRS_ADS.showGate() and showReward() events cleanly at natural moments
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenDailyGate = (ev: Event) => {
      if (!isFreeMode || selectedChannel) return;
      if (
        document.documentElement.dataset.mrsModalOpen === '1' ||
        isAccountModalOpen ||
        isLegalModalOpen ||
        isPremiumModalOpen
      ) {
        return;
      }
      const currentAdState = getStoredAdFreeState();
      if (currentAdState.isActive || currentAdState.isAdFree) return;
      const gateCheck = evaluateDailyGateNeed(dailyStatus);
      if (!gateCheck.needed) return;
      const detail = (ev as CustomEvent)?.detail;
      const triggerVal =
        detail?.trigger === 'app_open' ||
        detail?.trigger === 'channel_switch' ||
        detail?.trigger === 'viewing_timer'
          ? detail.trigger
          : gateCheck.trigger;
      setDailyGateTargetChannel(null);
      setDailyGateTrigger(triggerVal);
      setDailyGateAdNumber(gateCheck.adNumber);
      setDailyGateAdsRequired(gateCheck.adsRequired);
      setPendingPlayAction(null);
      setIsDailyGateOpen(true);
    };

    const onOpenRewardPrompt = () => {
      if (!isFreeMode) return;
      const currentAdState = getStoredAdFreeState();
      if (currentAdState.isActive || currentAdState.isAdFree) return;
      setRewardPromptState({
        isOpen: true,
        reason: 'vip_channel',
        channel: null,
      });
    };

    window.addEventListener('mrs_open_daily_gate', onOpenDailyGate);
    window.addEventListener('mrs_open_reward_prompt', onOpenRewardPrompt);
    return () => {
      window.removeEventListener('mrs_open_daily_gate', onOpenDailyGate);
      window.removeEventListener('mrs_open_reward_prompt', onOpenRewardPrompt);
    };
  }, [dailyStatus, isFreeMode, selectedChannel, isAccountModalOpen, isLegalModalOpen, isPremiumModalOpen]);

  useEffect(() => {
    if (userTier === 'vip') {
      clearRewardChannelSwitchCount();
    }
  }, [userTier]);

  useEffect(() => {
    if (rewardExpiredNotice === null || adFreeState.isActive) {
      rewardSwitchPromptShownRef.current = false;
      setSwitchUpgradeOffer(null);
    }
  }, [rewardExpiredNotice, adFreeState.isActive]);

  useEffect(() => {
    if (!switchUpgradeOffer) return;
    const t = window.setTimeout(() => {
      setSwitchUpgradeOffer(null);
    }, 15000);
    return () => window.clearTimeout(t);
  }, [switchUpgradeOffer]);

  // --- Autonomous Referral Engine & Live Heartbeat Loop ---
  useEffect(() => {
    // 1. Process incoming referral link (?ref=...)
    handleIncomingReferral();

    // 2. Sync any AI-granted VIP rewards (1-Week or 1-Month Passes)
    syncReferralVipReward((updatedState) => {
      setAdFreeState(updatedState);
    });

    // 3. Sync 12h delayed auto-activation for pending orders & check VIP entitlement on boot
    refreshEntitlement().catch(() => {});
    syncPendingOrderVip().then((res) => {
      if (res.claimed && res.entitlement) {
        const claimedMonths = Number(String(res.order?.plan || '1m').replace('m', '')) || 1;
        const persistedSource = getLastConversionSource();
        const resolvedClaimSource = persistedSource !== 'direct' ? persistedSource : 'boot_sync';
        trackVipOrderCompleted({
          orderId: res.order?.orderId || getLastOrderId(),
          plan: res.order?.plan || res.entitlement.plan,
          months: claimedMonths,
          channel: res.order?.channel,
          verificationMethod: res.order?.verificationMethod || 'auto_activate',
          autoActivated: true,
          source: resolvedClaimSource,
        });
        trackGaEvent('vip_code_activated', {
          duration_months: claimedMonths,
          source: resolvedClaimSource,
        });
        setAdFreeState({
          isActive: true,
          isAdFree: true,
          activatedAt: res.order?.autoActivatedAt || new Date().toISOString(),
          expiryDate: res.entitlement.expiresAt || '',
          durationMonths: claimedMonths,
          code: 'SERVER_VERIFIED',
          deviceId: getDeviceId()
        });
      }
    }).catch(() => {});

    // 4. Strip #admin hash if manually entered so site exposes no admin UI
    const handleHashChange = () => {
      if (window.location.hash === '#admin') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        setActiveView((prev) => (prev === 'admin' ? 'home' : prev));
      }
    };
    window.addEventListener('hashchange', handleHashChange);

    // 5. Background Stay/Watch Engagement Heartbeat (tracks 30-hour milestone)
    const heartbeatInterval = setInterval(() => {
      sendReferralHeartbeat(60);
      // Check for newly earned rewards periodically
      syncReferralVipReward((updatedState) => {
        setAdFreeState(updatedState);
      });
    }, 60000);

    return () => {
      clearInterval(heartbeatInterval);
      window.removeEventListener('hashchange', handleHashChange);
    };
  }, []);

  const [firstTimeVipExpiryTip, setFirstTimeVipExpiryTip] = useState(false);
  const [showFirstVisitTip, setShowFirstVisitTip] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && localStorage.getItem('mrs_first_visit_tip_seen') !== '1';
    } catch {
      return false;
    }
  });
  const dismissFirstVisitTip = useCallback(() => {
    setShowFirstVisitTip(false);
    try {
      localStorage.setItem('mrs_first_visit_tip_seen', '1');
    } catch {}
  }, []);

  useEffect(() => {
    const onFirstVipExpired = () => {
      setFirstTimeVipExpiryTip(true);
    };
    window.addEventListener('mrs_1h_vip_expired_first_time', onFirstVipExpired);
    return () => window.removeEventListener('mrs_1h_vip_expired_first_time', onFirstVipExpired);
  }, []);

  // Show "VIP unlocked for 1 hour" toast once after enterVipMode() reload
  useEffect(() => {
    try {
      if (consumeRewardJustUnlockedFlag()) {
        setCacheNotice('VIP unlocked for 1 hour');
        setTimeout(() => setCacheNotice(null), 5000);
      }
    } catch {}
  }, []);

  // Function to verify expiration/revocation and remove stale reward credentials via unified cleaner
  const verifyAndCleanExpiredAdFreeState = useCallback(() => {
    const result = cleanupExpiredOrRevokedRewardArtifacts({ markFirstTime1hExpiryTip: true });
    if (result.cleanedCount > 0 || result.expiredAdFreePass || result.deviceRevoked) {
      setAdFreeState(getStoredAdFreeState());
    }
  }, []);

  // Run expiration verification on application load and periodically
  useEffect(() => {
    verifyAndCleanExpiredAdFreeState();

    const checkExpirationAndFingerprint = () => {
      const currentDeviceId = getDeviceId();
      const current = getStoredAdFreeState();

      // Verify that if code is activated, device fingerprint matches current device
      if (current.isActive && current.deviceId && current.deviceId !== currentDeviceId) {
        const invalidState: AdFreeState = {
          ...current,
          deviceId: currentDeviceId,
          isActive: false,
        };
        localStorage.setItem('shahintv_adfree_activation', JSON.stringify(invalidState));
        setAdFreeState(invalidState);
        return;
      }

      setAdFreeState(current);
    };

    const interval = setInterval(() => {
      verifyAndCleanExpiredAdFreeState();
      checkExpirationAndFingerprint();
    }, 1000); // Check every 1 second for exact real-time 1-hour VIP expiration

    return () => clearInterval(interval);
  }, [verifyAndCleanExpiredAdFreeState]);

  // --- MRS VIP Entitlement Sync (Startup, 6-Hour Interval & visibilitychange) ---
  useEffect(() => {
    configureMrsVip({ apiBase: '' });

    const checkEntitlement = async () => {
      try {
        const ent = await refreshEntitlement();
        if (ent && ent.active && ent.expiresAt) {
          setAdFreeState(getStoredAdFreeState());
        } else if (ent && !ent.active && !ent.offline) {
          verifyAndCleanExpiredAdFreeState();
        }
      } catch (e) {
        // network error / offline fallback
      }
    };

    checkEntitlement();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkEntitlement();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // Refresh every 6 hours
    const sixHours = 6 * 60 * 60 * 1000;
    const interval = setInterval(checkEntitlement, sixHours);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      clearInterval(interval);
    };
  }, [verifyAndCleanExpiredAdFreeState]);

  // Real-time synchronization when Rewarded Ads / Codes update ad-free VIP status
  useEffect(() => {
    const handleAdUpdated = (e: any) => {
      const updated = e.detail || getStoredAdFreeState();
      setAdFreeState(updated);
      const updatedCode = String(updated?.code || '').trim().toUpperCase();
      const cachedEnt = getCachedEntitlement();
      const isRewardUnlock =
        updatedCode === 'REWARD_1H_VIP' ||
        updatedCode === 'SPONSOR_REWARD_1H' ||
        updatedCode === 'SPONSOR_REWARD_ACTIVE' ||
        updatedCode.startsWith('MONETAG_REWARD_') ||
        updatedCode.startsWith('CAMELLIA-REWARD_') ||
        cachedEnt?.plan === 'reward1h' ||
        (cachedEnt as any)?.plan === 'sponsor_reward' ||
        (cachedEnt as any)?.kind === 'reward' ||
        (cachedEnt as any)?.kind === 'sponsor_reward';
      if (updated?.isActive) {
        loadChannels(true).catch(() => {});
        if (isRewardUnlock) {
          setCacheNotice('VIP unlocked for 1 hour');
          setTimeout(() => setCacheNotice(null), 5000);
        }
      }
    };
    window.addEventListener('shahintv_adfree_updated', handleAdUpdated);
    return () => window.removeEventListener('shahintv_adfree_updated', handleAdUpdated);
  }, []);

  // Sync player, modal, and active view markers onto <html> for the central ad-manager.js gate
  useEffect(() => {
    try {
      const root = document.documentElement;
      root.dataset.mrsPlayerActive = selectedChannel ? '1' : '0';
      const anyProtectedModal = Boolean(
        isDailyGateOpen ||
        rewardPromptState.isOpen ||
        isPremiumModalOpen ||
        isAccountModalOpen ||
        isLegalModalOpen ||
        isReferralModalOpen ||
        isM3uModalOpen ||
        isAiModalOpen ||
        isCamelliaAutoDevOpen ||
        isMonthlyReportOpen
      );
      root.dataset.mrsModalOpen = anyProtectedModal ? '1' : '0';
      root.dataset.mrsView = activeView || 'home';
      window.dispatchEvent(
        new CustomEvent('mrs_ads_view_change', {
          detail: {
            view: activeView || 'home',
            modalOpen: anyProtectedModal,
            playerActive: Boolean(selectedChannel),
          },
        })
      );
    } catch {}
  }, [
    selectedChannel,
    isDailyGateOpen,
    rewardPromptState.isOpen,
    isPremiumModalOpen,
    isAccountModalOpen,
    isLegalModalOpen,
    isReferralModalOpen,
    isM3uModalOpen,
    isAiModalOpen,
    isCamelliaAutoDevOpen,
    isMonthlyReportOpen,
    activeView,
  ]);

  // Automated Visitor Analytics Heartbeat Ping
  useEffect(() => {
    const sendPing = () => {
      try {
        fetch('/api/analytics/ping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: window.location.pathname,
            channelWatched: selectedChannel?.name
          })
        }).catch(() => {});
      } catch (e) {}
    };

    sendPing();
    const interval = setInterval(sendPing, 20000); // Heartbeat every 20s
    return () => clearInterval(interval);
  }, [selectedChannel]);

  const [activePlaylistContext, setActivePlaylistContext] = useState<Channel[] | null>(null);

  const handleClosePlayer = useCallback(() => {
    const closingChannel = selectedChannel;
    const started = confirmedPlaybackStartRef.current;
    const watchedMs =
      closingChannel && started && started.channelId === closingChannel.id
        ? Math.max(0, Date.now() - started.startedAt)
        : 0;
    confirmedPlaybackStartRef.current = null;

    setSelectedChannel(null);
    setIsAppPip(false);

    if (!closingChannel || promptedMatchIdsRef.current.has(closingChannel.id)) {
      return;
    }

    const currentAdState = getStoredAdFreeState();
    const isVipActive = Boolean(currentAdState.isActive || currentAdState.isAdFree);
    const rewardAvailable = Boolean(
      adConfig.monetag?.rewardedEnabled || adConfig.rewards?.anyRewardedAvailable
    );
    let cooldownActive = false;
    try {
      const rewardApi = (window as any).MRS_REWARD_ADS;
      if (rewardApi) {
        if (typeof rewardApi.getCooldownRemainingMinutes === 'function' && rewardApi.getCooldownRemainingMinutes() > 0) {
          cooldownActive = true;
        } else if (typeof rewardApi.isAvailable === 'function') {
          const avail = rewardApi.isAvailable();
          if (avail && avail.available === false) {
            cooldownActive = true;
          }
        }
      }
    } catch {}

    if (
      canPromptRewardedVipOnEvent({
        reason: 'major_match_finished',
        isFreeMode,
        isVipActive,
        rewardAvailable,
        cooldownActive,
        watchedMs,
        channel: closingChannel,
      })
    ) {
      promptedMatchIdsRef.current.add(closingChannel.id);
      setRewardPromptState({
        isOpen: true,
        reason: 'major_match_finished',
        channel: closingChannel,
      });
    }
  }, [selectedChannel, isFreeMode, adConfig.monetag?.rewardedEnabled, adConfig.rewards?.anyRewardedAvailable]);

  useEffect(() => {
    const handlePopState = () => {
      if (selectedChannel) {
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
        handleClosePlayer();
        return;
      }

      if (activeView !== 'home') {
        setActiveView('home');
        return;
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [selectedChannel, activeView, handleClosePlayer]);

  const handleSelectChannel = useCallback((channel: Channel, contextChannels?: Channel[]) => {
    const currentAdState = getStoredAdFreeState();
    const isVipActive = Boolean(currentAdState.isActive || currentAdState.isAdFree);
    const wasAlreadyPlaying = Boolean(selectedChannel);
    if (isVipChannel(channel) && isFreeMode && !isVipActive) {
      trackGaEvent('vip_channel_locked_tap', {
        channel_id: channel.id,
        channel_name: channel.name,
      });
      setRewardPromptState({
        isOpen: true,
        reason: 'vip_channel',
        channel,
      });
      return;
    }

    addToWatchHistory(channel);
    let context = contextChannels;

    if (!context || context.length === 0) {
      if (channel.category) {
        const catName = channel.category.toLowerCase().trim();
        const categoryMatches = sortedChannels.filter(c => 
          (c.category || '').toLowerCase().trim() === catName
        );
        if (categoryMatches.length > 0) {
          context = categoryMatches;
        }
      }
    }

    if (!context || context.length === 0) {
      context = sortedChannels;
    }

    setActivePlaylistContext(context);

    triggerChannelAdCheckAndExecute(channel, async (resolvedChannel?: Channel) => {
      let targetToPlay = resolvedChannel || channel;
      if (!targetToPlay.m3u8Url && !targetToPlay.url) {
        try {
          const freshList = await loadChannels(true);
          const refreshedMatch = findMatchingChannel(freshList, targetToPlay);
          if (refreshedMatch && (refreshedMatch.m3u8Url || refreshedMatch.url)) {
            targetToPlay = refreshedMatch;
          }
        } catch {}
      }
      trackGaEvent('channel_selected', {
        channel_id: targetToPlay.id,
        channel_name: targetToPlay.name,
        category: targetToPlay.category || 'General',
      });
      setIsAppPip(false);
      setSelectedChannel(targetToPlay);

      // Track smooth ad-free channel switching while user is in 1-hour reward mode
      if (userTier === 'reward' && wasAlreadyPlaying) {
        recordRewardChannelSwitch();
      }
      // Track frequent free sports channel switches for knockout/seasonal bundle recommendations
      if (
        isFreeMode &&
        !isVipActive &&
        wasAlreadyPlaying &&
        selectedChannel?.id !== targetToPlay.id &&
        isMajorMatchChannel(targetToPlay)
      ) {
        setSportsSwitchCount(recordSportsChannelSwitch(targetToPlay));
      }

      // Zero-interruption conversion offer cleanly on natural channel switch after 1-hour rewarded pass ends
      if (
        isFreeMode &&
        !isVipActive &&
        wasAlreadyPlaying &&
        rewardExpiredNotice !== null &&
        !rewardSwitchPromptShownRef.current
      ) {
        rewardSwitchPromptShownRef.current = true;
        const teaser = getSportsMatchTeaser(targetToPlay);
        const isSports = Boolean(
          teaser.isLiveSports ||
            /sport|cricket|football|soccer|ipl|world cup|f1/i.test(
              `${targetToPlay.category || ''} ${targetToPlay.name || ''}`
            )
        );
        setSwitchUpgradeOffer({
          channelName: targetToPlay.name,
          isSports,
          cooldownMinutes: rewardExpiredNotice,
          switchesExperienced: getRewardChannelSwitchCount(),
        });
      }
    });
  }, [
    selectedChannel,
    sortedChannels,
    triggerChannelAdCheckAndExecute,
    addToWatchHistory,
    isFreeMode,
    userTier,
    rewardExpiredNotice,
    findMatchingChannel,
  ]);


  const handleNext = useCallback(() => {
    if (!selectedChannel) return;
    
    const activeList = (activePlaylistContext && activePlaylistContext.length > 0) 
      ? activePlaylistContext 
      : sortedChannels;
      
    if (!activeList.length) return;

    let idx = activeList.findIndex(c => c.id === selectedChannel.id);
    if (idx === -1) {
      idx = activeList.findIndex(c => c.name.toLowerCase().trim() === selectedChannel.name.toLowerCase().trim());
    }
    if (idx === -1) {
      idx = activeList.findIndex(c => c.m3u8Url === selectedChannel.m3u8Url);
    }

    if (idx !== -1) {
      const nextIdx = (idx + 1) % activeList.length;
      handleSelectChannel(activeList[nextIdx], activeList);
    } else {
      handleSelectChannel(activeList[0], activeList);
    }
  }, [selectedChannel, activePlaylistContext, sortedChannels, handleSelectChannel]);

  const handlePrev = useCallback(() => {
    if (!selectedChannel) return;

    const activeList = (activePlaylistContext && activePlaylistContext.length > 0) 
      ? activePlaylistContext 
      : sortedChannels;
      
    if (!activeList.length) return;

    let idx = activeList.findIndex(c => c.id === selectedChannel.id);
    if (idx === -1) {
      idx = activeList.findIndex(c => c.name.toLowerCase().trim() === selectedChannel.name.toLowerCase().trim());
    }
    if (idx === -1) {
      idx = activeList.findIndex(c => c.m3u8Url === selectedChannel.m3u8Url);
    }

    if (idx !== -1) {
      const prevIdx = (idx - 1 + activeList.length) % activeList.length;
      handleSelectChannel(activeList[prevIdx], activeList);
    } else {
      handleSelectChannel(activeList[activeList.length - 1], activeList);
    }
  }, [selectedChannel, activePlaylistContext, sortedChannels, handleSelectChannel]);

  // Mobile devices only: After opening the site, tap anywhere on the screen un-mutes the playing stream
  useEffect(() => {
    if (!isMobileDevice()) return;

    const handleMobileDocumentTap = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('#channel-guide, button[data-mute-btn], [data-no-auto-unmute], [role="dialog"]')) {
        return;
      }
      const videos = document.querySelectorAll('video');
      videos.forEach(v => {
        if (v.muted || v.volume === 0) {
          try {
            v.muted = false;
            v.volume = 1;
            if (v.paused) v.play().catch(() => {});
          } catch (e) {}
        }
      });
    };

    window.addEventListener('touchstart', handleMobileDocumentTap, { passive: true, capture: true });
    window.addEventListener('click', handleMobileDocumentTap, { capture: true });

    return () => {
      window.removeEventListener('touchstart', handleMobileDocumentTap, { capture: true });
      window.removeEventListener('click', handleMobileDocumentTap, { capture: true });
    };
  }, []);



  // Strict Rule for Android TV devices:
  // "while open this site in android tv device, ask for premium vip access. without premium vip access, can't access the site. this rule only for Android TV devices."
  const isAndroidTv = useMemo(() => isAndroidTvDevice(), []);

  if (isAndroidTv && !adFreeState.isActive && !adFreeState.isAdFree) {
    return (
      <Suspense fallback={<div className="min-h-screen bg-[#070A11]" />}>
        <AndroidTvVipGate
          onActivated={(newState) => {
            setAdFreeState(newState);
          }}
        />
      </Suspense>
    );
  }

  if (activeView === 'smart-tv' || activeView === 'play-android-tv') {
    return (
      <Suspense fallback={<div className="min-h-screen bg-[#070A11]" />}>
        <SmartTvPlayer 
          channels={sortedChannels} 
          onClose={() => {
            setTvModeExited(true);
            setActiveView('home');
          }} 
          favorites={favorites} 
          setFavorites={setFavorites} 
          onChannelError={markChannelOffline}
          detectedLocation={detectedLocation}
          locationSource={locationSource}
        />
      </Suspense>
    );
  }

  if (activeView === 'minimal-tv') {
    return (
      <Suspense fallback={<div className="min-h-screen bg-[#070A11]" />}>
        <MinimalTvPlayer
          channels={sortedChannels}
          onClose={() => setActiveView('home')}
          onChannelError={markChannelOffline}
          detectedLocation={detectedLocation}
          locationSource={locationSource}
        />
      </Suspense>
    );
  }

  return (
    <div className="flex w-full h-screen bg-[var(--theme-bg,#070A11)] text-white overflow-hidden font-sans select-none relative">
      
      {/* Desktop Sidebar */}
      {(!selectedChannel || isAppPip) && (
        <Sidebar 
          isMobileMenuOpen={isMobileMenuOpen} 
          onCloseMobileMenu={() => setIsMobileMenuOpen(false)} 
          activeView={activeView} 
          setActiveView={setActiveView}
          onOpenPremiumModal={() => openVipModal(1, 'default', 'sidebar')}
          onOpenReferralModal={() => setIsReferralModalOpen(true)}
          onOpenMonthlyReport={() => setIsMonthlyReportOpen(true)}
          onOpenAccountModal={handleOpenAccountModal}
          onOpenLegalModal={handleOpenLegalModal}
          adFreeState={adFreeState}
          onRewardedGranted={(newState) => setAdFreeState(newState)}
          onClearCache={handleClearCache}
          totalChannelsCount={sortedChannels.length}
          favoritesCount={favorites.length}
        />
      )}
      {/* Main Content Area */}
      <div className="flex-1 flex flex-col h-full overflow-hidden w-full relative">
        
        {cacheNotice && (
          <div className="fixed top-5 right-5 z-[120] btn-premium-primary text-white px-4 py-3 rounded-xl shadow-2xl flex items-center gap-3 text-xs font-black">
            <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
            <span>{cacheNotice}</span>
          </div>
        )}

        {expiredNotice && isFreeMode && (
          <div className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-[126] w-[92%] max-w-md p-3.5 rounded-xl bg-[rgba(12,18,40,0.96)] border border-amber-400/50 shadow-[0_18px_45px_rgba(0,0,0,0.92)] backdrop-blur-xl flex items-center justify-between gap-3 text-white">
            <div className="min-w-0">
              <p className="text-xs font-bold text-amber-300">VIP Plan Expired</p>
              <p className="text-[11px] text-white/80 leading-snug mt-0.5">
                Your VIP plan has expired. Renew to go ad-free.
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  dismissExpiredNotice();
                  openVipModal(1, 'plan_expired', 'plan_expired');
                }}
                className="min-h-[36px] px-3 py-1.5 rounded-lg btn-premium-gold text-xs font-extrabold cursor-pointer shrink-0"
              >
                Renew VIP
              </button>
              <button
                type="button"
                aria-label="Dismiss VIP plan expired notice"
                onClick={dismissExpiredNotice}
                className="w-9 h-9 flex items-center justify-center rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4 shrink-0" />
              </button>
            </div>
          </div>
        )}

        {rewardExpiredNotice !== null && isFreeMode && !selectedChannel && !adFreeState.isActive && (
          <div className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-[126] w-[92%] max-w-xl p-3.5 rounded-xl bg-[rgba(12,18,40,0.96)] border border-amber-400/50 shadow-[0_18px_45px_rgba(0,0,0,0.92)] backdrop-blur-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-white">
            <div className="min-w-0">
              <p className="text-xs font-bold text-amber-300">Free VIP Hour Ended</p>
              <p className="text-[11px] text-white/85 leading-snug mt-0.5">
                {getRewardChannelSwitchCount() > 0
                  ? `You enjoyed ${getRewardChannelSwitchCount()} ad-free channel switch${getRewardChannelSwitchCount() === 1 ? '' : 'es'}. `
                  : ''}
                {rewardExpiredNotice > 0
                  ? `Watch another ad in ${rewardExpiredNotice} minutes, or keep zero-ad switching with VIP.`
                  : 'Watch another ad now, or keep zero-ad switching with VIP.'}
              </p>
              <p className="text-[11px] text-emerald-300 font-semibold mt-1">
                Save 10 TK on 2M · Save 50 TK on 6M · Save 100 TK on 12M VIP Passes.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {rewardExpiredNotice <= 0 && (
                <WatchAdVipButton
                  variant="header"
                  trackingSource="reward_expired"
                  adFreeState={adFreeState}
                  onAfterClick={dismissRewardExpiredNotice}
                />
              )}
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  dismissRewardExpiredNotice();
                  openVipModal(6, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg btn-premium-gold text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                6M (-50 TK)
              </button>
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  dismissRewardExpiredNotice();
                  openVipModal(12, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                12M (-100 TK)
              </button>
              <button
                type="button"
                aria-label="Dismiss free hour ended message"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  dismissRewardExpiredNotice();
                }}
                className="w-9 h-9 flex items-center justify-center rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4 shrink-0" />
              </button>
            </div>
          </div>
        )}


        {firstTimeVipExpiryTip && rewardExpiredNotice === null && isFreeMode && !selectedChannel && !expiredNotice && !adFreeState.isActive && !adFreeState.isAdFree && (
          <div className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-[125] w-[92%] max-w-xl p-3.5 rounded-xl bg-[rgba(12,18,40,0.96)] border border-[#F5B301]/50 shadow-[0_18px_45px_rgba(0,0,0,0.92)] backdrop-blur-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-white midnight-glass-noise">
            <div className="min-w-0">
              <p className="text-xs font-bold text-[#F5B301]">Free VIP Hour Ended</p>
              <p className="text-[11px] text-white/80 leading-snug mt-0.5">
                {getRewardChannelSwitchCount() > 0
                  ? `You switched ${getRewardChannelSwitchCount()} channels ad-free. `
                  : ''}
                Keep uninterrupted streaming forever or wait for the next free reward slot.
              </p>
              <p className="text-[11px] text-emerald-300 font-semibold mt-1">
                6 Months saves 50 TK · 12 Months saves 100 TK
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  setFirstTimeVipExpiryTip(false);
                  openVipModal(6, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg btn-premium-gold text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                6M (-50 TK)
              </button>
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  setFirstTimeVipExpiryTip(false);
                  openVipModal(12, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                12M (-100 TK)
              </button>
              <button
                type="button"
                aria-label="Dismiss VIP expiry tip"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  setFirstTimeVipExpiryTip(false);
                }}
                className="w-9 h-9 flex items-center justify-center rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4 shrink-0" />
              </button>
            </div>
          </div>
        )}

        {switchUpgradeOffer && isFreeMode && !adFreeState.isActive && !adFreeState.isAdFree && (
          <div
            data-reward-switch-offer="1"
            role="status"
            className="fixed bottom-24 sm:bottom-8 left-4 right-4 sm:right-auto sm:max-w-lg z-[124] p-3.5 rounded-xl bg-[rgba(12,18,40,0.95)] border border-amber-400/45 shadow-[0_18px_45px_rgba(0,0,0,0.9)] backdrop-blur-xl flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 text-white"
          >
            <div className="min-w-0">
              <p className="text-xs font-bold text-amber-300 truncate">
                Free VIP Hour Ended · Switched to {switchUpgradeOffer.channelName}
              </p>
              <p className="text-[11px] text-white/85 leading-snug mt-0.5">
                {switchUpgradeOffer.switchesExperienced > 0
                  ? `Loved ${switchUpgradeOffer.switchesExperienced} ad-free switch${switchUpgradeOffer.switchesExperienced === 1 ? '' : 'es'}? `
                  : ''}
                Watch {switchUpgradeOffer.isSports ? 'the rest of the match' : 'the rest of the day'} uninterrupted — 6M saves 50 TK, 12M saves 100 TK.
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  setSwitchUpgradeOffer(null);
                  dismissRewardExpiredNotice();
                  openVipModal(6, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg btn-premium-gold text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                6M (-50 TK)
              </button>
              <button
                type="button"
                onClick={() => {
                  clearRewardChannelSwitchCount();
                  setSwitchUpgradeOffer(null);
                  dismissRewardExpiredNotice();
                  openVipModal(12, 'reward_expired', 'reward_expired');
                }}
                className="mrs-free-upsell min-h-[36px] px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[11px] font-extrabold cursor-pointer shrink-0 whitespace-nowrap"
              >
                12M (-100 TK)
              </button>
              <button
                type="button"
                aria-label="Dismiss channel switch VIP offer"
                onClick={() => setSwitchUpgradeOffer(null)}
                className="w-8 h-8 flex items-center justify-center rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4 shrink-0" />
              </button>
            </div>
          </div>
        )}
        
        {/* Comfortable Rewarded Sponsor Gateway (Free Mode Only) */}
        {isFreeMode && (
          <RewardedAdInterstitial
            isOpen={isRewardedAdOpen}
            onClose={() => setIsRewardedAdOpen(false)}
            onProceed={handleProceedAfterAd}
            adFreeState={adFreeState}
            onRewardedGranted={(newState) => {
              setAdFreeState(newState);
            }}
            title={rewardedAdTitle}
            dwellSeconds={remoteConfig.adsConfig.dwellTimerSeconds || 5}
          />
        )}

        {(!selectedChannel || isAppPip) && <TopHeader 
          searchQuery={searchQuery} 
          setSearchQuery={setSearchQuery} 
          channels={sortedChannels}
          onSelectChannel={handleSelectChannel}
          onSelectHome={() => {
            setSelectedChannel(null);
            setIsAppPip(false);
            setActiveView('home');
          }}
          isMobileMenuOpen={isMobileMenuOpen} 
          setIsMobileMenuOpen={setIsMobileMenuOpen} 
          isRefreshing={isRefreshing}
          lastRefreshed={lastRefreshed}
          isAutoRefreshEnabled={isAutoRefreshEnabled}
          setIsAutoRefreshEnabled={setIsAutoRefreshEnabled}
          refreshIntervalSec={refreshIntervalSec}
          setRefreshIntervalSec={setRefreshIntervalSec}
          onManualRefresh={() => loadChannels(true)}
          onOpenPremiumModal={() => openVipModal(1, 'default', 'header')}
          onOpenM3uManager={() => setIsM3uModalOpen(true)}
          onOpenAiChat={() => setIsAiModalOpen(true)}
          adFreeState={adFreeState}
          onRewardedGranted={(newState) => setAdFreeState(newState)}
          onOpenMultiScreen={() => setActiveView('minimal-tv')}
          onOpenAccountModal={handleOpenAccountModal}
          searchHistory={searchHistory}
          onClearSearchHistory={clearSearchHistory}
          renewalReminder={renewalReminder}
          onQuickRenew={(months) => {
            dismissRenewalReminder();
            openVipModal(months, 'renewal_reminder', 'renewal_reminder', 'packages');
          }}
        />}

        {/* First-Visit Free Access Utility Bar (Theme-Reactive Broadcast Strip) */}
        {showFirstVisitTip && isFreeMode && !selectedChannel && !adFreeState.isActive && (
          <div
            role="region"
            aria-label="Free access notice"
            className="shrink-0 relative overflow-hidden bg-[var(--theme-surface,#0E131F)]/95 [background-image:linear-gradient(90deg,var(--theme-accent-soft,rgba(14,165,233,0.16))_0%,rgba(255,255,255,0.015)_55%,rgba(245,158,11,0.08)_100%)] backdrop-blur-xl border-b border-[var(--theme-border,rgba(56,189,248,0.22))] px-3 sm:px-4 lg:px-8 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]"
          >
            <div className="max-w-[1720px] mx-auto flex items-center justify-between gap-2.5 sm:gap-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  aria-hidden="true"
                  className="w-7 h-7 rounded-lg bg-[var(--theme-accent-soft,rgba(14,165,233,0.20))] border border-[var(--theme-border,rgba(56,189,248,0.32))] flex items-center justify-center shrink-0 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
                >
                  <Tv className="w-3.5 h-3.5 text-[var(--theme-accent,#38BDF8)] shrink-0" />
                </span>
                <span className="text-xs sm:text-[13px] font-medium text-[#E2E8F0] leading-snug tracking-[0.01em]">
                  Free access = one short ad per day. VIP removes ads.
                </span>
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    dismissFirstVisitTip();
                    openVipModal(1, 'default', 'header');
                  }}
                  className="mrs-free-upsell inline-flex items-center gap-1.5 min-h-[36px] px-2.5 sm:px-3 py-1.5 rounded-lg btn-premium-gold text-[11px] sm:text-xs font-bold whitespace-nowrap cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/80"
                >
                  <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span>Go VIP</span>
                </button>
                <button
                  type="button"
                  aria-label="Dismiss free access note"
                  onClick={dismissFirstVisitTip}
                  className="w-10 h-10 flex items-center justify-center rounded-lg text-[#C9D1E0]/80 hover:text-white hover:bg-white/10 border border-transparent hover:border-white/10 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent,#38BDF8)]"
                >
                  <X className="w-4 h-4 shrink-0" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Automated Renewal Reminder Header Banner (48h before paid VIP expires, one-time per expiry cycle) */}
        {(!selectedChannel || isAppPip) && renewalReminder.shouldShow && (
          <div
            data-vip-renewal-banner="1"
            className="shrink-0 bg-[var(--theme-surface,#0E131F)]/95 [background-image:linear-gradient(90deg,rgba(245,158,11,0.14)_0%,rgba(255,255,255,0.015)_60%,rgba(245,158,11,0.06)_100%)] backdrop-blur-xl border-b border-amber-400/35 px-3 sm:px-4 lg:px-8 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]"
          >
            <div className="max-w-[1720px] mx-auto flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5 min-w-0 text-xs sm:text-[13px]">
                <span
                  aria-hidden="true"
                  className="w-7 h-7 rounded-lg bg-amber-500/15 border border-amber-400/35 flex items-center justify-center shrink-0"
                >
                  <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                </span>
                <div className="min-w-0">
                  <span className="font-bold text-amber-300">VIP Renewal Reminder:</span>{' '}
                  <span className="text-[#E2E8F0]">
                    Your {renewalReminder.planMonths}-Month VIP Pass expires in{' '}
                    <strong className="text-white tabular-nums">{renewalReminder.remainingLabel}</strong>. Renew cleanly to keep zero ads.
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    dismissRenewalReminder();
                    openVipModal(renewalReminder.planMonths, 'renewal_reminder', 'renewal_reminder');
                  }}
                  className="min-h-[36px] px-3 py-1.5 rounded-lg btn-premium-gold text-[11px] sm:text-xs font-extrabold text-white cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/80"
                >
                  Renew {renewalReminder.planMonths}M Pass
                </button>
                {renewalReminder.planMonths !== 6 && (
                  <button
                    type="button"
                    onClick={() => {
                      dismissRenewalReminder();
                      openVipModal(6, 'renewal_reminder', 'renewal_reminder');
                    }}
                    className="hidden sm:inline-flex items-center min-h-[36px] px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/40 text-[11px] font-extrabold text-emerald-300 cursor-pointer whitespace-nowrap"
                  >
                    6M (-50 TK)
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Dismiss VIP renewal reminder"
                  onClick={dismissRenewalReminder}
                  className="w-10 h-10 flex items-center justify-center rounded-lg text-[#C9D1E0]/80 hover:text-white hover:bg-white/10 border border-transparent hover:border-white/10 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/80"
                >
                  <X className="w-4 h-4 shrink-0" />
                </button>
              </div>
            </div>
          </div>
        )}


        {(!selectedChannel || isAppPip) && (
          activeView === 'ai' ? (
            <AiCopilotView 
              channels={sortedChannels}
              onSelectChannel={handleSelectChannel}
              selectedChannel={selectedChannel}
              onOpenM3uManager={() => setIsM3uModalOpen(true)}
              onOpenAutoDev={() => setIsCamelliaAutoDevOpen(true)}
            />
          ) : isLoading ? (
            <div className="flex-1 flex flex-col items-center justify-center text-white h-full">
               <div className="w-12 h-12 border-4 border-[var(--theme-accent,#38BDF8)] border-t-transparent rounded-full animate-spin mb-4" />
               <h2 className="text-xl font-medium text-[#C9D1E0]">Loading Channels...</h2>
            </div>
          ) : error ? (
            <div className="flex-1 flex flex-col items-center justify-center text-white h-full px-4 text-center">
               <h2 className="text-2xl font-bold text-red-500 mb-2">Failed to load channels</h2>
               <p className="text-[#C9D1E0] max-w-md">{error}</p>
               <button
                 type="button"
                 onClick={() => window.location.reload()}
                 className="mt-6 min-h-[44px] px-6 py-2.5 btn-premium-primary rounded-lg font-bold transition-colors cursor-pointer"
               >
                 Retry
               </button>
            </div>
          ) : sortedChannels.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-white h-full">
               <h2 className="text-2xl font-medium text-[#C9D1E0]">No channels found</h2>
            </div>
          ) : (
            <Home 
              channels={sortedChannels} 
              onSelectChannel={handleSelectChannel} 
              searchQuery={searchQuery} 
              setSearchQuery={setSearchQuery}
              activeView={activeView} 
              setActiveView={setActiveView} 
              favorites={favorites} 
              setFavorites={setFavorites} 
              performanceData={performanceData}
              watchHistory={watchHistory}
              searchHistory={searchHistory}
              onClearWatchHistory={clearWatchHistory}
              onClearSearchHistory={clearSearchHistory}
              onOpenAiChat={() => setIsAiModalOpen(true)}
              adFreeState={adFreeState}
              sportsSwitchCount={sportsSwitchCount}
              onRewardedGranted={(newState) => setAdFreeState(newState)}
              onOpenVipModal={(months, source) =>
                openVipModal(months || 1, 'default', source || 'home_match_perks')
              }
            />
          )
        )}


        <div 
          id="player-container" 
          className={
            isAppPip 
              ? "fixed bottom-20 right-4 sm:bottom-6 sm:right-6 w-[300px] sm:w-[380px] z-50 rounded-xl overflow-hidden shadow-2xl shadow-black/95 border border-[var(--theme-border-accent,rgba(56,189,248,0.5))] transition-all bg-[var(--theme-bg,#070A11)] backdrop-blur-xl flex flex-col"
              : (selectedChannel ? "absolute inset-0 z-50 bg-black flex-1 w-full h-full relative" : "hidden")
          }
        >
          {selectedChannel && (
            <>
              {isAppPip && (
                <div className="bg-black/45 backdrop-blur-md border-b border-white/15 px-2.5 py-2 flex items-center justify-between gap-2 pointer-events-auto shrink-0 z-[70]">
                  <div 
                    onClick={() => setIsAppPip(false)}
                    className="flex items-center gap-2 min-w-0 pr-1 cursor-pointer group"
                    title="Click to restore full player"
                  >
                    <Radio className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span className="text-[11px] sm:text-xs font-extrabold text-white group-hover:text-amber-300 truncate transition-colors">
                      {selectedChannel.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePrev();
                      }}
                      className="w-9 h-9 flex items-center justify-center rounded-lg player-ctrl-btn text-white hover:text-amber-300 transition-all cursor-pointer shrink-0 motion-reduce:transition-none"
                      title="Previous Channel"
                      aria-label="Previous Channel"
                    >
                      <SkipBack className="w-4 h-4 text-amber-400 shrink-0" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleNext();
                      }}
                      className="w-9 h-9 flex items-center justify-center rounded-lg player-ctrl-btn text-white hover:text-amber-300 transition-all cursor-pointer shrink-0 motion-reduce:transition-none"
                      title="Next Channel"
                      aria-label="Next Channel"
                    >
                      <SkipForward className="w-4 h-4 text-amber-400 shrink-0" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsAppPip(false);
                      }}
                      className="h-9 px-2.5 flex items-center justify-center gap-1 rounded-lg player-ctrl-btn-active text-white text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider transition-all cursor-pointer shrink-0 motion-reduce:transition-none"
                      title="Expand Player"
                    >
                      <Maximize className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                      <span className="hidden sm:inline">Expand</span>
                    </button>
                    <button 
                      type="button"
                      id="player-pip-close-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleClosePlayer();
                      }}
                      className="w-9 h-9 flex items-center justify-center rounded-lg player-ctrl-btn-danger text-white transition-all cursor-pointer shrink-0 motion-reduce:transition-none"
                      title="Close Stream"
                      aria-label="Close Stream"
                    >
                      <X className="w-4 h-4 text-rose-300 shrink-0" />
                    </button>
                  </div>
                </div>
              )}

              <div className={isAppPip ? "w-full aspect-video relative" : "w-full h-full relative"}>
                <Suspense fallback={
                  <div className="flex items-center justify-center w-full h-full bg-[var(--theme-bg,#070A11)]">
                    <div className="w-10 h-10 border-4 border-[var(--theme-accent,#38BDF8)] border-t-transparent rounded-full animate-spin"></div>
                  </div>
                }>
                  <VideoPlayer
                    channel={selectedChannel}
                    allChannels={sortedChannels}
                    onSelectChannel={(ch) => handleSelectChannel(ch, sortedChannels)}
                    onNext={handleNext}
                    onPrev={handlePrev}
                    onMinimizePip={() => setIsAppPip(true)}
                    onToggleSidebar={handleClosePlayer}
                    onClose={handleClosePlayer}
                    isSidebarOpen={false}
                    onChannelError={markChannelOffline}
                    adFreeState={adFreeState}
                    onRewardedGranted={(newState) => setAdFreeState(newState)}
                    onOpenVipModal={(months = 1) => openVipModal(months, 'default', 'banner_player_below')}
                    onPlaybackConfirmed={(ch) => {
                      if (!confirmedPlaybackStartRef.current || confirmedPlaybackStartRef.current.channelId !== ch.id) {
                        confirmedPlaybackStartRef.current = { channelId: ch.id, startedAt: Date.now() };
                      }
                      trackGaEvent('stream_play_started', {
                        channel_id: ch.id,
                        channel_name: ch.name,
                      });
                    }}
                    detectedLocation={detectedLocation}
                    locationSource={locationSource}
                  />
                </Suspense>
              </div>
            </>
          )}
        </div>
      </div>
      
      {/* Mobile Bottom Nav */}
      {(!selectedChannel || isAppPip) && (
        <BottomNav 
          activeView={activeView} 
          setActiveView={setActiveView} 
          onOpenPremiumModal={() => openVipModal(1, 'default', 'mobile_bar')}
          onOpenAccountModal={handleOpenAccountModal}
          adFreeState={adFreeState}
          isMobileMenuOpen={isMobileMenuOpen}
        />
      )}

      {/* Premium / Ad-Free Modal */}
      <PremiumModal 
        isOpen={isPremiumModalOpen} 
        onClose={handleClosePremiumModal} 
        adFreeState={adFreeState} 
        onStateChange={(newState) => setAdFreeState(newState)}
        initialMonths={premiumInitialMonths}
        initialTab={premiumInitialTab}
        initialCode={premiumInitialCode}
        initialEmail={premiumInitialEmail}
        onOpenAccountDevices={() => {
          handleClosePremiumModal();
          setAccountInitialTab('account');
          setIsAccountModalOpen(true);
        }}
        onTabChange={(nextTab) => {
          setPremiumInitialTab(nextTab);
          try {
            if (typeof window !== 'undefined' && window.history?.replaceState) {
              const lowerHash = (window.location.hash || '').trim().toLowerCase();
              if (lowerHash.startsWith('#vip') || lowerHash === '#redeem' || lowerHash === '#redeem-vip' || lowerHash === '#perks') {
                const url = new URL(window.location.href);
                url.hash = `#vip-${nextTab}`;
                window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
              }
            }
          } catch {}
        }}
        upgradeContext={premiumUpgradeContext}
        upgradeSource={premiumUpgradeSource}
        channels={sortedChannels}
        sportsSwitchCount={sportsSwitchCount}
      />

      {/* Referral System & Milestone Offers Modal */}
      <ReferralModal
        isOpen={isReferralModalOpen}
        onClose={() => setIsReferralModalOpen(false)}
        adFreeState={adFreeState}
        onStateChange={(newState) => setAdFreeState(newState)}
        onOpenPremiumModal={() => {
          setIsReferralModalOpen(false);
          openVipModal(1, 'default', 'referral_modal');
        }}
      />

      {/* Camellia Autonomous M3U & Site Source Manager */}
      <M3uManagerModal
        isOpen={isM3uModalOpen}
        onClose={() => setIsM3uModalOpen(false)}
        onRefreshChannels={() => loadChannels(true)}
      />

      {/* Camellia Interactive Site Assistant & Stream Doctor Modal */}
      <AiAssistantModal
        isOpen={isAiModalOpen}
        onClose={() => setIsAiModalOpen(false)}
        channels={sortedChannels}
        onSelectChannel={handleSelectChannel}
        selectedChannel={selectedChannel}
        onOpenM3uManager={() => setIsM3uModalOpen(true)}
        onOpenAutoDev={() => setIsCamelliaAutoDevOpen(true)}
      />

      {/* Camellia 24/7 Autonomous Self-Development Engine Modal */}
      <CamelliaAutoDevModal
        isOpen={isCamelliaAutoDevOpen}
        onClose={() => setIsCamelliaAutoDevOpen(false)}
      />

      {/* Executive Monthly Report Modal for M R S */}
      <MonthlyReportModal
        isOpen={isMonthlyReportOpen}
        onClose={() => setIsMonthlyReportOpen(false)}
      />

      {/* Friendly Daily Free TV Ad Gate (1 ad/day default, configurable to 2; Free Mode Only) */}
      {isFreeMode && (
        <DailyAdGateModal
          isOpen={isDailyGateOpen}
          trigger={dailyGateTrigger}
          adNumber={dailyGateAdNumber}
          adsRequired={dailyGateAdsRequired}
          targetChannel={dailyGateTargetChannel}
          adFreeState={adFreeState}
          onUnlocked={handleDailyGateUnlocked}
          onCancel={handleDailyGateCancel}
          onOpenVipModal={() => openVipModal(1, 'default', 'daily_gate')}
          onRewardedGranted={(newState) => setAdFreeState(newState)}
        />
      )}

      {/* Event-Triggered 1-Hour Free VIP Reward Prompt (Only on VIP channel tap or after a major match) */}
      {isFreeMode && (
        <RewardVipPromptModal
          isOpen={rewardPromptState.isOpen}
          reason={rewardPromptState.reason}
          channel={rewardPromptState.channel}
          channels={sortedChannels}
          adFreeState={adFreeState}
          onClose={() => setRewardPromptState(prev => ({ ...prev, isOpen: false }))}
          onOpenVipModal={(months, source) =>
            openVipModal(
              months || 6,
              'default',
              source || (rewardPromptState.reason === 'vip_channel' ? 'vip_lock' : 'post_match')
            )
          }
          onRewardedGranted={async (newState) => {
            setAdFreeState(newState);
            const pendingVipChannel =
              rewardPromptState.reason === 'vip_channel' ? rewardPromptState.channel : null;
            setRewardPromptState(prev => ({ ...prev, isOpen: false, channel: null }));
            if (pendingVipChannel) {
              let resolved = pendingVipChannel;
              if (!resolved.m3u8Url && !resolved.url) {
                try {
                  const refreshed = await loadChannels(true);
                  const matched = findMatchingChannel(refreshed, resolved);
                  if (matched) resolved = matched;
                } catch {}
              }
              addToWatchHistory(resolved);
              setIsAppPip(false);
              setSelectedChannel(resolved);
            } else {
              loadChannels(true).catch(() => {});
            }
          }}
        />
      )}

      {/* Account, Devices, Favorites & Support Center Modal */}
      <AccountSupportModal
        isOpen={isAccountModalOpen}
        onClose={() => setIsAccountModalOpen(false)}
        initialTab={accountInitialTab}
        adFreeState={adFreeState}
        onStateChange={(newState) => {
          setAdFreeState(newState);
          if (!newState.isActive) {
            loadChannels(true).catch(() => {});
          }
        }}
        onOpenPremiumModal={(tab, months) =>
          openVipModal(months || 1, 'default', 'account_modal', tab || 'packages')
        }
        onOpenLegalModal={handleOpenLegalModal}
        favoritesCount={favorites.length}
        watchHistoryCount={watchHistory.length}
        onClearWatchHistory={clearWatchHistory}
        onNavigateFavorites={() => {
          setIsAccountModalOpen(false);
          setActiveView('favorites');
        }}
      />

      {/* Legal, Refund, Privacy, DMCA & About M R S TV Modal */}
      <LegalPolicyModal
        isOpen={isLegalModalOpen}
        onClose={() => setIsLegalModalOpen(false)}
        initialTab={legalInitialTab}
      />

      {/* Monetag Multi-Tag & Push Ad System Manager (Free Mode Only; Enforces VIP Ad-Free Immunity & Telemetry) */}
      {isFreeMode && (
        <MonetagAdManager
          adFreeState={adFreeState}
          onRewardedGranted={(newState) => setAdFreeState(newState)}
        />
      )}

      {/* Vercel Web Analytics */}
      <Analytics />
    </div>
  );
}


