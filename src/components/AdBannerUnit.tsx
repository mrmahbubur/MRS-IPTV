import React, { useState, useEffect, useRef, useMemo } from 'react';
import { ExternalLink, Crown, X, Tag } from 'lucide-react';
import {
  AdZoneConfig,
  getDynamicAdZones,
  recordAdEvent,
} from '../lib/adSystem';
import { AdFreeState } from '../types';
import { useRemoteConfig } from '../hooks/useRemoteConfig';
import { useAdGate, detectClientVipState } from '../lib/useAdGate';

interface AdBannerUnitProps {
  placement: 'home-top' | 'catalog-inline' | 'player-below' | 'player-overlay' | 'sidebar-card';
  adFreeState?: AdFreeState;
  onRewardedGranted?: (state: AdFreeState) => void;
  onOpenVipModal?: () => void;
  compact?: boolean;
  refreshTrigger?: string | number;
}

interface ResolvedBannerItem {
  id: string;
  title: string;
  network: string;
  subtitle: string;
  ctaText: string;
  href: string;
  zoneObj: AdZoneConfig;
}

const BANNER_CYCLE_STORAGE_KEY = 'mrs_ads_banner_cycle_idx';

const PLACEMENT_INDEX_OFFSETS: Record<string, number> = {
  'home-top': 0,
  'catalog-inline': 1,
  'sidebar-card': 2,
  'player-below': 3,
  'player-overlay': 4,
};

function getInitialBannerIndex(placement: string, count: number): number {
  if (count <= 0) return 0;
  const offset = PLACEMENT_INDEX_OFFSETS[placement] ?? 0;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(BANNER_CYCLE_STORAGE_KEY);
      const parsed = raw !== null ? parseInt(raw, 10) : 0;
      const base = Number.isInteger(parsed) && parsed >= 0 ? parsed % count : 0;
      if (placement === 'home-top') {
        window.localStorage.setItem(BANNER_CYCLE_STORAGE_KEY, String((base + 1) % count));
      }
      return (base + offset) % count;
    }
  } catch {}
  return offset % count;
}

export const AdBannerUnit: React.FC<AdBannerUnitProps> = ({
  placement,
  adFreeState,
  onOpenVipModal,
  compact = false,
  refreshTrigger,
}) => {
  const remoteConfig = useRemoteConfig();
  const { isFreeMode, isVipLocked, adConfig } = useAdGate();
  const clientVip = detectClientVipState();
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.innerWidth >= 1024;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const updateViewport = () => setIsDesktopViewport(window.innerWidth >= 1024);
    updateViewport();
    window.addEventListener('resize', updateViewport);
    return () => window.removeEventListener('resize', updateViewport);
  }, []);

  const isVip = isVipLocked || clientVip.isVip || clientVip.isLocked || Boolean(adFreeState?.isActive);
  const canRenderAds =
    isFreeMode &&
    !isVip &&
    adConfig.formats.banner &&
    Boolean(adConfig.monetag?.showRegularAds) &&
    remoteConfig.adsConfig.enabled &&
    placement !== 'player-overlay' &&
    (placement !== 'player-below' || isDesktopViewport);

  const items: ResolvedBannerItem[] = useMemo(() => {
    if (!adConfig.monetag?.showRegularAds) return [];
    return getDynamicAdZones().map((z) => ({
      id: z.zoneId,
      title: z.label,
      network: z.network,
      subtitle: z.subtitle,
      ctaText: z.ctaText,
      href: z.url,
      zoneObj: z,
    }));
  }, [adConfig.monetag?.showRegularAds, adConfig.monetag?.zones]);

  const [itemIndex, setItemIndex] = useState(() => getInitialBannerIndex(placement, items.length));
  const [isDismissed, setIsDismissed] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const [isInViewport, setIsInViewport] = useState(false);
  const verifiedKeyRef = useRef<string>('');

  const activeItem = items.length > 0 ? items[itemIndex % items.length] : null;

  useEffect(() => {
    if (!canRenderAds || refreshTrigger === undefined || items.length === 0) return;
    setItemIndex((prev) => (prev + 1) % items.length);
    setIsDismissed(false);
  }, [refreshTrigger, canRenderAds, items.length]);

  useEffect(() => {
    if (!canRenderAds || isDismissed || !containerRef.current) return;
    const el = containerRef.current;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setIsInViewport(entry.isIntersecting && entry.intersectionRatio >= 0.5);
        }
      },
      { threshold: [0, 0.5, 1] }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [canRenderAds, isDismissed]);

  useEffect(() => {
    if (!canRenderAds || isDismissed || !isInViewport || !activeItem) return;
    const key = `${activeItem.id}-${placement}-${refreshTrigger || 0}`;
    if (verifiedKeyRef.current === key) return;

    const viewTimer = setTimeout(() => {
      if (verifiedKeyRef.current !== key) {
        verifiedKeyRef.current = key;
        recordAdEvent('impression', activeItem.zoneObj, placement);
      }
    }, 1000);

    return () => clearTimeout(viewTimer);
  }, [activeItem, placement, isInViewport, canRenderAds, isDismissed, refreshTrigger]);

  // Collapse empty/blocked ad container cleanly using dynamic emptySlotCollapseMs cap
  useEffect(() => {
    if (!canRenderAds || isDismissed) return;
    const collapseMs = adConfig.monetag?.caps?.emptySlotCollapseMs ?? 4000;
    const timer = setTimeout(() => {
      const el = containerRef.current;
      if (el && el.getBoundingClientRect().height < 10) {
        setIsDismissed(true);
      }
    }, collapseMs);
    return () => clearTimeout(timer);
  }, [canRenderAds, isDismissed, adConfig.monetag?.caps?.emptySlotCollapseMs]);

  if (!canRenderAds || isDismissed || !activeItem) return null;

  // Reserved CLS-free size box: Desktop 728x90 (or static desktop-only below-player unit), Mobile 320x50
  const reservedSizeClasses =
    placement === 'player-below'
      ? 'hidden lg:flex w-[728px] max-w-full h-[90px] static'
      : compact
        ? 'w-[320px] max-w-full h-[50px]'
        : 'w-[320px] h-[50px] md:w-[728px] md:h-[90px] max-w-full';

  if (adConfig.testMode) {
    return (
      <div
        ref={containerRef}
        data-ad-slot={placement}
        data-dynamic-slot="1"
        className={`ad-slot ad-banner-slot ${reservedSizeClasses} mx-auto rounded-xl border border-dashed border-amber-400/60 bg-amber-500/10 px-3 md:px-4 flex items-center justify-between gap-2 text-xs text-amber-200 overflow-hidden`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="ad-label px-1.5 py-0.5 rounded bg-amber-400 text-[#050816] font-mono font-black text-[10px] uppercase shrink-0">
            <span className="md:hidden">[TEST 320x50]</span>
            <span className="hidden md:inline">[TEST 728x90]</span>
          </span>
          <span className="truncate font-semibold">
            Monetag · {activeItem.title}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {onOpenVipModal && (
            <button
              type="button"
              onClick={onOpenVipModal}
              className="mrs-free-upsell shrink-0 text-[11px] font-bold text-amber-300 hover:text-white underline cursor-pointer whitespace-nowrap"
            >
              Go VIP
            </button>
          )}
          <button
            type="button"
            aria-label="Close ad"
            onClick={() => setIsDismissed(true)}
            className="w-8 h-8 flex items-center justify-center rounded-md hover:bg-white/10 text-amber-200 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  const handleAdClick = () => {
    recordAdEvent('click', activeItem.zoneObj, placement);
  };

  return (
    <div
      ref={containerRef}
      data-ad-slot={placement}
      data-dynamic-slot="1"
      className={`ad-slot ad-banner-slot ${reservedSizeClasses} mx-auto premium-card rounded-xl px-3 md:px-5 flex items-center justify-between gap-2.5 md:gap-4 overflow-hidden border border-amber-400/40 bg-[#0E131F]`}
    >
      <a
        href={activeItem.href}
        target="_blank"
        rel="nofollow noopener noreferrer"
        data-ad-link="true"
        onClick={handleAdClick}
        className="flex items-center gap-2.5 md:gap-3.5 min-w-0 flex-1 cursor-pointer group"
      >
        <div className="w-8 h-8 md:w-11 md:h-11 rounded-lg bg-amber-500/15 border border-amber-400/40 flex items-center justify-center text-amber-400 shrink-0">
          <Tag className="w-4 h-4 md:w-5 md:h-5 shrink-0" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[10px] md:text-[11px] text-[#C9D1E0] truncate">
            <span className="ad-label font-mono uppercase tracking-wider text-amber-400 font-bold shrink-0">
              Ad · Monetag
            </span>
            <span className="hidden md:inline text-white/40" aria-hidden="true">·</span>
            <span className="hidden md:inline truncate text-emerald-400 font-semibold">
              {activeItem.network}
            </span>
          </div>
          <p className="text-xs md:text-sm font-extrabold text-white group-hover:text-amber-300 truncate transition-colors">
            {activeItem.title}
          </p>
        </div>
      </a>

      <div className="flex items-center gap-1.5 md:gap-2.5 shrink-0">
        {onOpenVipModal && (
          <button
            type="button"
            onClick={onOpenVipModal}
            className="mrs-free-upsell hidden md:inline-flex h-9 px-3 rounded-lg btn-premium-glass text-xs font-bold items-center gap-1.5 cursor-pointer text-amber-300 hover:text-white whitespace-nowrap"
            title="Go ad-free with VIP"
          >
            <Crown className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>Go VIP</span>
          </button>
        )}

        <a
          href={activeItem.href}
          target="_blank"
          rel="nofollow noopener noreferrer"
          data-ad-link="true"
          onClick={handleAdClick}
          className="h-8 md:h-9 px-2.5 md:px-4 rounded-lg btn-premium-primary text-white font-bold text-[11px] md:text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <span>{activeItem.ctaText}</span>
          <ExternalLink className="w-3 h-3 md:w-3.5 md:h-3.5 shrink-0" />
        </a>

        <button
          type="button"
          aria-label="Hide ad banner"
          onClick={() => setIsDismissed(true)}
          className="w-8 h-8 md:w-9 md:h-9 flex items-center justify-center rounded-lg text-[#C9D1E0] hover:text-white hover:bg-white/10 cursor-pointer shrink-0"
          title="Hide ad"
        >
          <X className="w-3.5 h-3.5 shrink-0" />
        </button>
      </div>
    </div>
  );
};
