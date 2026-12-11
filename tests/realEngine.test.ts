import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const {
  generateCamelliaAutoDevAnalysis,
  generateMonthlyExecutiveEmailReport,
  handleAiDiagnoseStream,
} = await import('../server/ai.ts');

test('1. generateCamelliaAutoDevAnalysis reflects real measuredLatencyMs and optimalProxyMode', async () => {
  const savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = '';
  try {
    const pendingRes = await generateCamelliaAutoDevAnalysis({
      runId: 'run_pending',
      trigger: 'test',
      channelsCount: 100,
      sourcesCount: 2,
      activeVisitors: 3,
      optimalProxyMode: 'chrome',
      measuredLatencyMs: 0,
      cacheEfficiency: '100%',
      singleDeviceIntegrity: '100%',
    });
    assert.match(pendingRes.speedRating, /Pending Benchmark/i);
    assert.ok(!pendingRes.speedRating.includes('135ms'));

    const fastRes = await generateCamelliaAutoDevAnalysis({
      runId: 'run_fast',
      trigger: 'test',
      channelsCount: 100,
      sourcesCount: 2,
      activeVisitors: 3,
      optimalProxyMode: 'smarters',
      measuredLatencyMs: 310,
      cacheEfficiency: '100%',
      singleDeviceIntegrity: '100%',
    });
    assert.match(fastRes.speedRating, /A FAST \(310ms Avg Latency\)/);
    assert.match(fastRes.autonomousTuneSummary, /SMARTERS/);
  } finally {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
  }
});

test('2. generateMonthlyExecutiveEmailReport omits fabricated USD figures and uses Monetag Dashboard authority', async () => {
  const savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = '';
  try {
    const report = await generateMonthlyExecutiveEmailReport({
      monthName: 'December',
      year: 2026,
      systemStats: {
        totalChannels: 420,
        totalSources: 5,
        uptimeHours: '12.5 hours',
        channelsRepaired: 4,
        errorsFixed: 2,
        cacheEntries: 18,
        proxyFailoversResolved: 9,
      },
      visitorStats: {
        liveActiveVisitors: 7,
        totalUniqueVisitors: 54,
        totalPageViews: 190,
        totalStreamSessions: 83,
        deviceDistribution: { 'Smart TV': 2, Mobile: 4, Desktop: 1, Tablet: 0 },
        popularChannels: [{ channel: 'T Sports', count: 14 }],
      },
      premiumStats: {
        totalActiveVipUsers: 3,
        newVipSubscribersThisMonth: 1,
        expiredCleanedCount: 0,
        singleDeviceIntegrityRate: '100% Locked (1-Device Strict)',
        referralVipRewardsCount: 0,
        totalRevenueEstimated: '৳ 150 BDT',
        activePackagesBreakdown: { '1-Month': 3 },
      },
      monetizationStats: {
        allTimeSponsorImpressions: 42,
        allTimeSponsorClicks: 6,
        activeAdLinksCount: 10,
        totalClicks: 6,
        dailyPassesUnlocked: 19,
        rewardHoursGranted: 5,
        funnelGateShown: 24,
        funnelGateCompleted: 21,
      },
    });

    assert.ok(report.htmlContent.includes('Monetag Dashboard (Authoritative)'));
    assert.ok(report.textContent.includes('Monetag Dashboard (Authoritative)'));
    assert.ok(report.textContent.includes('19'));
    assert.ok(report.textContent.includes('5'));
    assert.ok(!report.textContent.includes('Tracked Ad Revenue'));
  } finally {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
  }
});

test('3. handleAiDiagnoseStream enforces SSRF guard on private stream URLs and lowest-latency logic exists', async () => {
  await assert.rejects(
    () =>
      handleAiDiagnoseStream({
        channelName: 'Internal Probe',
        m3u8Url: 'http://127.0.0.1:8080/live.m3u8',
        PROXY_USER_AGENTS: { vlc: 'VLC/3.0', chrome: 'Chrome', smarters: 'Smarters', smarttv: 'SmartTV' },
      }),
    /Forbidden|localhost|private/i
  );

  const aiSource = fs.readFileSync(path.join(process.cwd(), 'server', 'ai.ts'), 'utf8');
  assert.ok(aiSource.includes('latency < bestLatencyMs'), 'handleAiDiagnoseStream must select the lowest latency profile');
});

test('4. Client EPG and AdSystem code paths use /api/epg and zero fabricated local CPM USD math', () => {
  const epgSource = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'epg.ts'), 'utf8');
  assert.ok(epgSource.includes("'/api/epg?url='"), 'epg.ts must request /api/epg instead of blocked /api/proxy');
  assert.ok(!epgSource.includes("'/api/proxy?url='"));

  const adSystemSource = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'adSystem.ts'), 'utf8');
  assert.ok(!adSystemSource.includes('impressionValue'), 'adSystem.ts must not calculate fake CPM USD impression revenue');
  assert.ok(!adSystemSource.includes('clickValue'), 'adSystem.ts must not calculate fake CPM USD click revenue');
});

test('5. resolveEffectiveDailyPolicy enforces 1-ad cap during Dhaka peak match hours and >25% drop-off guard', async () => {
  const { resolveEffectiveDailyPolicy, isDhakaPeakMatchWindow, getAdSettings } = await import(
    '../server/adsRouter.ts'
  );
  const baseSettings = getAdSettings();

  // 20:00 Asia/Dhaka = 14:00 UTC -> peak match hours active
  const peakUtcMs = Date.UTC(2026, 11, 10, 14, 0, 0);
  // 10:00 Asia/Dhaka = 04:00 UTC -> off-peak hours
  const offPeakUtcMs = Date.UTC(2026, 11, 10, 4, 0, 0);

  assert.equal(isDhakaPeakMatchWindow(peakUtcMs), true);
  assert.equal(isDhakaPeakMatchWindow(offPeakUtcMs), false);

  const settingsWithTwoAndPeak = {
    ...baseSettings,
    daily: {
      ...baseSettings.daily,
      requiredAdsPerDay: 2,
      peakMatchAutoOneAd: true,
      autoDropOffProtect: true,
    },
  };

  const peakResolved = resolveEffectiveDailyPolicy(settingsWithTwoAndPeak, {
    nowMs: peakUtcMs,
    metricsOverride: { gateShown: 12, dropOffPercent: 10 },
  });
  assert.equal(peakResolved.peakMatchWindowActive, true);
  assert.equal(peakResolved.effectiveRequiredAdsPerDay, 1);
  assert.match(String(peakResolved.optimizerReason || ''), /Peak match hours/i);

  const offPeakResolved = resolveEffectiveDailyPolicy(settingsWithTwoAndPeak, {
    nowMs: offPeakUtcMs,
    metricsOverride: { gateShown: 12, dropOffPercent: 10 },
  });
  assert.equal(offPeakResolved.peakMatchWindowActive, false);
  assert.equal(offPeakResolved.dropOffAutoGuardActive, false);
  assert.equal(offPeakResolved.effectiveRequiredAdsPerDay, 2);

  // Off-peak + high drop-off (>25% with >=20 gateShown) triggers Drop-Off Auto-Guard
  const highDropOffResolved = resolveEffectiveDailyPolicy(settingsWithTwoAndPeak, {
    nowMs: offPeakUtcMs,
    metricsOverride: { gateShown: 40, dropOffPercent: 32.5 },
  });
  assert.equal(highDropOffResolved.dropOffAutoGuardActive, true);
  assert.equal(highDropOffResolved.effectiveRequiredAdsPerDay, 1);
  assert.match(String(highDropOffResolved.optimizerReason || ''), /Auto-guard/i);
});

test('6. getPreKickoffMatchHighlight prioritizes live or pre-kickoff cricket/football match metadata', async () => {
  const { getPreKickoffMatchHighlight } = await import('../src/lib/channelVip.ts');

  const channels: any[] = [
    { id: 'news1', name: 'Somoy News', category: 'News', url: 'https://example.com/news.m3u8' },
    {
      id: 'sport1',
      name: 'T Sports HD',
      category: 'Sports',
      currentProgram: 'Pre-show: Bangladesh vs India Toss Soon',
      nextProgram: 'Up next: Live Cricket T20',
      matchSnippet: {
        teams: 'BAN vs IND',
        statusBadge: 'KICKOFF SOON',
        eventStage: 'Pre-Match',
      },
      url: 'https://example.com/tsports.m3u8',
    },
  ];

  const highlight = getPreKickoffMatchHighlight(channels);
  assert.ok(highlight);
  assert.equal(highlight.channel.id, 'sport1');
  assert.equal(highlight.teaserBadge, 'KICKOFF SOON');
  assert.match(highlight.matchTitle, /BAN vs IND/);

  assert.equal(getPreKickoffMatchHighlight([channels[0]]), null);
});

test('7. Free-only pre-kickoff highlight and post-reward 6M/12M switch conversion paths are guarded', () => {
  const homeSource = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'Home.tsx'), 'utf8');
  assert.ok(homeSource.includes('data-pre-kickoff-vip="1"'));
  assert.ok(homeSource.includes("userTier === 'none' || userTier === 'daily'"));

  const gateModalSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'DailyAdGateModal.tsx'),
    'utf8'
  );
  assert.ok(gateModalSource.includes('data-gate-match-highlight="1"'));
  assert.ok(gateModalSource.includes('isMajorMatchChannel'));

  const appSource = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
  assert.ok(appSource.includes('recordRewardChannelSwitch'));
  assert.ok(appSource.includes('6M (-50 TK)'));
  assert.ok(appSource.includes('12M (-100 TK)'));
  assert.ok(appSource.includes('switchesExperienced'));
});

test('8. getRegionalTournamentHighlight extracts real tournament/finals metadata and 6M/12M savings bundles', async () => {
  const { getRegionalTournamentHighlight } = await import('../src/lib/channelVip.ts');

  const nonSportsOnly: any[] = [
    { id: 'c1', name: 'Somoy News', category: 'News', url: 'https://example.com/news.m3u8' },
  ];
  assert.equal(getRegionalTournamentHighlight(nonSportsOnly), null);

  const finalsLineup: any[] = [
    ...nonSportsOnly,
    {
      id: 's1',
      name: 'T Sports HD',
      category: 'Sports',
      currentProgram: 'BPL Semi-Final Live',
      matchSnippet: { teams: 'Comilla vs Fortune Barishal', eventStage: 'Semi-Final' },
      url: 'https://example.com/tsports.m3u8',
    },
    {
      id: 's2',
      name: 'Star Sports 1',
      category: 'Sports',
      currentProgram: 'Cricket Highlight',
      url: 'https://example.com/star1.m3u8',
    },
  ];

  const highlight = getRegionalTournamentHighlight(finalsLineup);
  assert.ok(highlight);
  assert.equal(highlight.tournamentName, 'BPL Cricket');
  assert.equal(highlight.isMajorFinal, true);
  assert.equal(highlight.sportsChannelCount, 2);
  assert.equal(highlight.recommendedBundles[0].months, 6);
  assert.equal(highlight.recommendedBundles[0].savingsLabel, 'Save 50 TK');
  assert.equal(highlight.recommendedBundles[1].months, 12);
  assert.equal(highlight.recommendedBundles[1].savingsLabel, 'Save 100 TK');
});

test('9. AdminDashboardView wires verified Monetag rewarded activation, 2-Ad Peak preset, and live report refresh without changing default disabled config', async () => {
  const adminSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'AdminDashboardView.tsx'),
    'utf8'
  );
  assert.ok(adminSrc.includes('MONETAG_CANONICAL_ZONES'));
  assert.ok(adminSrc.includes('data-rewarded-zone-activation="1"'));
  assert.ok(adminSrc.includes('data-activate-verified-rewarded="1"'));
  assert.ok(adminSrc.includes('data-peak-two-ad-preset="1"'));
  assert.ok(adminSrc.includes('data-peak-optimizer-telemetry="1"'));
  assert.ok(adminSrc.includes('refreshAdsReports'));

  const backendCfg = await import('../server/mrs-iptv-backend/src/config.js');
  assert.equal(backendCfg.config.rewards.monetagRewardedEnabled, false);
  assert.equal(typeof backendCfg.config.daily.peakMatchAutoOneAd, 'boolean');
  assert.equal(typeof backendCfg.config.daily.autoDropOffProtect, 'boolean');
});

test('10. Tournament bundles render in PremiumModal, RewardVipPromptModal, and Home with VIP exclusion guards', () => {
  const premiumSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'),
    'utf8'
  );
  assert.ok(premiumSrc.includes('data-tournament-bundle-highlight="1"'));
  assert.ok(premiumSrc.includes('!isVipActive && tournamentHighlight'));

  const rewardModalSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'RewardVipPromptModal.tsx'),
    'utf8'
  );
  assert.ok(rewardModalSrc.includes('data-reward-tournament-bundle="1"'));
  assert.ok(rewardModalSrc.includes('12M Season · -100 TK'));
  assert.ok(rewardModalSrc.includes('if (!isOpen || !isFreeMode || effectiveVip) return null'));

  const homeSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'Home.tsx'),
    'utf8'
  );
  assert.ok(homeSrc.includes('6M (-50 TK)'));
  assert.ok(homeSrc.includes('12M (-100 TK)'));
  assert.ok(homeSrc.includes("userTier === 'daily' && isFreeMode && !adFreeState?.isActive && !adFreeState?.isAdFree"));
});

test('11. Peak match & auto drop-off protection settings sync end-to-end with regional tournament spotlight UI', () => {
  const adsConfigSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'ads.config.js'), 'utf8');
  assert.ok(adsConfigSrc.includes('peakMatchAutoOneAd: false'));
  assert.ok(adsConfigSrc.includes('autoDropOffProtect: true'));

  const useAdGateSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'useAdGate.ts'), 'utf8');
  assert.ok(useAdGateSrc.includes('staticCfg.daily?.peakMatchAutoOneAd'));
  assert.ok(useAdGateSrc.includes('staticCfg.daily?.autoDropOffProtect'));

  const dailyAdGateSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'dailyAdGate.ts'), 'utf8');
  assert.ok(dailyAdGateSrc.includes('peakMatchWindowActive: Boolean(parsed.peakMatchWindowActive)'));
  assert.ok(dailyAdGateSrc.includes('dropOffAutoGuardActive: Boolean(parsed.dropOffAutoGuardActive)'));

  const adsRouterSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'adsRouter.ts'), 'utf8');
  assert.ok(adsRouterSrc.includes('baseAdsRequired: effectivePolicy.baseRequiredAdsPerDay'));
  assert.ok(adsRouterSrc.includes('peakMatchWindowActive: effectivePolicy.peakMatchWindowActive'));

  const gateModalSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'DailyAdGateModal.tsx'),
    'utf8'
  );
  assert.ok(gateModalSrc.includes('data-peak-match-gate-note="1"'));

  const homeSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'Home.tsx'), 'utf8');
  assert.ok(homeSrc.includes('data-regional-tournament-spotlight="1"'));
  assert.ok(homeSrc.includes('FINALS SPOTLIGHT'));
});

test('12. Auto drop-off safety snap telemetry and peak-hour rewarded slot pairing compute from real policy and DB state', async () => {
  const adsRouter = await import('../server/adsRouter.ts');
  const baseSettings = adsRouter.getAdSettings();

  // Dhaka 20:00 (UTC 14:00) is inside the 18:00-00:59 BD peak window
  const peakUtcMs = Date.UTC(2026, 11, 10, 14, 0, 0);
  // Dhaka 11:00 (UTC 05:00) is outside the evening peak window
  const offPeakUtcMs = Date.UTC(2026, 11, 10, 5, 0, 0);

  const twoAdGuardedSettings = {
    ...baseSettings,
    daily: {
      ...baseSettings.daily,
      requiredAdsPerDay: 2,
      peakMatchAutoOneAd: false,
      autoDropOffProtect: true,
    },
  };
  const snapped = adsRouter.resolveEffectiveDailyPolicy(twoAdGuardedSettings, {
    nowMs: offPeakUtcMs,
    metricsOverride: { gateShown: 40, dropOffPercent: 32 },
  });
  assert.equal(snapped.baseRequiredAdsPerDay, 2);
  assert.equal(snapped.effectiveRequiredAdsPerDay, 1);
  assert.equal(snapped.dropOffAutoGuardActive, true);
  assert.equal(snapped.autoSnappedToOneAd, true);

  const unguarded = adsRouter.resolveEffectiveDailyPolicy(
    {
      ...twoAdGuardedSettings,
      daily: { ...twoAdGuardedSettings.daily, autoDropOffProtect: false },
    },
    {
      nowMs: offPeakUtcMs,
      metricsOverride: { gateShown: 40, dropOffPercent: 32 },
    }
  );
  assert.equal(unguarded.effectiveRequiredAdsPerDay, 2);
  assert.equal(unguarded.dropOffAutoGuardActive, false);
  assert.equal(unguarded.autoSnappedToOneAd, false);

  const sinceIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const disabledRewardSettings = {
    ...baseSettings,
    monetag: {
      ...baseSettings.monetag,
      rewarded: { ...baseSettings.monetag.rewarded, enabled: false },
    },
  };
  const peakMissing = adsRouter.getPeakRewardPairingSummary(disabledRewardSettings, sinceIso, peakUtcMs);
  assert.equal(peakMissing.peakMatchWindowActive, true);
  assert.equal(peakMissing.rewardedReady, false);
  assert.equal(peakMissing.status, 'peak_missing_rewarded');
  assert.equal(typeof peakMissing.rewardedConversionsDuringPeak, 'number');
  assert.equal(typeof peakMissing.totalRewardedConversions, 'number');
  assert.equal(typeof peakMissing.peakRewardSharePercent, 'number');
  assert.equal(typeof peakMissing.peakRewardStarts, 'number');
  assert.equal(typeof peakMissing.totalRewardedStarts, 'number');
  assert.equal(typeof peakMissing.peakClaimRatePercent, 'number');
  assert.equal(typeof peakMissing.totalClaimRatePercent, 'number');
  assert.match(peakMissing.pairingRecommendation || '', /Peak Dhaka match hours/i);

  const standbyUnpaired = adsRouter.getPeakRewardPairingSummary(disabledRewardSettings, sinceIso, offPeakUtcMs);
  assert.equal(standbyUnpaired.peakMatchWindowActive, false);
  assert.equal(standbyUnpaired.status, 'standby_unpaired');

  const enabledRewardSettings = {
    ...baseSettings,
    monetag: {
      ...baseSettings.monetag,
      rewarded: {
        ...baseSettings.monetag.rewarded,
        enabled: true,
        zoneId: '10862749',
      },
    },
  };
  const activePaired = adsRouter.getPeakRewardPairingSummary(enabledRewardSettings, sinceIso, peakUtcMs);
  assert.equal(activePaired.peakMatchWindowActive, true);
  assert.equal(activePaired.rewardedReady, true);
  assert.equal(activePaired.status, 'active_paired');
  assert.match(activePaired.pairingRecommendation || '', /Peak 1h VIP pairing is active/i);

  const standbyPaired = adsRouter.getPeakRewardPairingSummary(enabledRewardSettings, sinceIso, offPeakUtcMs);
  assert.equal(standbyPaired.peakMatchWindowActive, false);
  assert.equal(standbyPaired.status, 'standby_paired');

  const dailySnap = adsRouter.getDailyStatusSnapshot({
    deviceId: null,
    resolvedTier: 'none',
    resolvedExpiresAt: null,
    settings: baseSettings,
  });
  assert.equal(typeof dailySnap.autoSnappedToOneAd, 'boolean');

  const adsRouterSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'adsRouter.ts'), 'utf8');
  assert.ok(adsRouterSrc.includes('autoSnappedToOneAd: effectivePolicy.autoSnappedToOneAd'));
  assert.ok(adsRouterSrc.includes('peakRewardPairing'));
  assert.ok(adsRouterSrc.includes('policyWarning'));
});

test('13. Sports switch tracking triggers seasonal 6M/12M bundle UI and Admin safety alerts preserve VIP zero-ad guards', async () => {
  const { shouldRecommendSeasonalBundle, getRecommendedSeasonalBundleMonths } = await import('../src/lib/channelVip.ts');

  const normalSports = [
    {
      id: 'tsports-1',
      name: 'T Sports HD',
      category: 'Sports',
      currentProgram: 'Cricket League Live',
      url: 'https://example.com/tsports.m3u8',
    },
  ];
  assert.equal(shouldRecommendSeasonalBundle(normalSports, 1), false);
  assert.equal(getRecommendedSeasonalBundleMonths(normalSports, 1), null);
  assert.equal(shouldRecommendSeasonalBundle(normalSports, 3), true);
  assert.equal(getRecommendedSeasonalBundleMonths(normalSports, 3), 6);
  assert.equal(getRecommendedSeasonalBundleMonths(normalSports, 5), 12);

  const nonSports = [
    {
      id: 'news-1',
      name: 'Channel 24',
      category: 'News',
      currentProgram: 'Evening Bulletin',
      url: 'https://example.com/news.m3u8',
    },
  ];
  assert.equal(shouldRecommendSeasonalBundle(nonSports, 5), false);
  assert.equal(getRecommendedSeasonalBundleMonths(nonSports, 5), null);

  const finalsSports = [
    {
      id: 'ipl-final',
      name: 'Star Sports 1',
      category: 'Cricket',
      currentProgram: 'IPL Semi-Final Live',
      url: 'https://example.com/star1.m3u8',
    },
  ];
  assert.equal(shouldRecommendSeasonalBundle(finalsSports, 0), true);
  assert.equal(getRecommendedSeasonalBundleMonths(finalsSports, 0), 12);

  const adminSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'AdminDashboardView.tsx'),
    'utf8'
  );
  assert.ok(adminSrc.includes('data-dropoff-safety-warning="1"'));
  assert.ok(adminSrc.includes('data-peak-reward-pairing="1"'));
  assert.ok(adminSrc.includes('Peak Share:'));
  assert.ok(adminSrc.includes('Starts (Peak/Total):'));
  assert.ok(adminSrc.includes('Peak Claim Rate:'));
  assert.ok(adminSrc.includes('totalClaimRatePercent'));
  assert.ok(adminSrc.includes('Auto-Snapped 2'));

  const homeSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'Home.tsx'),
    'utf8'
  );
  assert.ok(homeSrc.includes('data-sports-switch-bundle-bar="1"'));
  assert.ok(homeSrc.includes('Peak Match Hour'));
  assert.ok(homeSrc.includes('!adFreeState?.isActive && !adFreeState?.isAdFree'));

  const gateSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'DailyAdGateModal.tsx'),
    'utf8'
  );
  assert.ok(gateSrc.includes('Peak 1h Ad-Free'));
  assert.ok(gateSrc.includes('Peak match auto-snap:'));
  assert.ok(gateSrc.includes('autoSnappedToOneAd'));

  const appSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'App.tsx'),
    'utf8'
  );
  assert.ok(appSrc.includes('evaluateDailyGateNeed(dailyStatus, { isChannelSwitch })'));

  const watchBtnSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'WatchAdVipButton.tsx'),
    'utf8'
  );
  assert.ok(watchBtnSrc.includes('Peak 1h VIP free'));

  const premiumSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'),
    'utf8'
  );
  assert.ok(premiumSrc.includes('data-finals-knockout-checkout="1"'));
  assert.ok(premiumSrc.includes('getRecommendedSeasonalBundleMonths'));
  assert.ok(premiumSrc.includes('!isVipActive && (tournamentHighlight?.isMajorFinal || sportsSwitchCount >= 3'));
});




