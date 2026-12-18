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
  ] as any;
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
  ] as any;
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
  ] as any;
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

test('14. detectMatchIntermission identifies real halftime/innings breaks and below-player nudges exclude VIP/reward users', async () => {
  const { detectMatchIntermission } = await import('../src/lib/channelVip.ts');

  const cricketBreak = detectMatchIntermission({
    id: 'tsports',
    name: 'T Sports HD',
    category: 'Sports',
    currentProgram: 'BAN vs IND · Innings Break',
    matchSnippet: { teams: 'BAN vs IND', eventStage: 'Innings Break' },
  });
  assert.ok(cricketBreak);
  assert.equal(cricketBreak.isCricketBreak, true);
  assert.equal(cricketBreak.isHalftime, false);
  assert.match(cricketBreak.stageLabel, /Innings Break/i);

  const footballHalftime = detectMatchIntermission({
    id: 'sony-ten',
    name: 'Sony Ten 2',
    category: 'Sports',
    currentProgram: 'UCL Quarter-Final - Half-Time',
  });
  assert.ok(footballHalftime);
  assert.equal(footballHalftime.isHalftime, true);
  assert.equal(footballHalftime.stageLabel, 'Halftime Break');

  // Non-sports or active live play without break keywords must return null
  assert.equal(
    detectMatchIntermission({
      id: 'news-tv',
      name: 'Somoy TV',
      category: 'News',
      currentProgram: 'Half-time Bulletin',
    }),
    null
  );
  assert.equal(
    detectMatchIntermission({
      id: 'live-play',
      name: 'Star Sports 1',
      category: 'Sports',
      currentProgram: 'IPL Live: Over 14.2',
    }),
    null
  );

  const playerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.ok(playerSrc.includes('data-intermission-trial-nudge="1"'));
  assert.ok(playerSrc.includes('!isVip'));
  assert.ok(playerSrc.includes("userTier === 'none' || userTier === 'daily'"));

  const homeSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'Home.tsx'), 'utf8');
  assert.ok(homeSrc.includes('data-home-intermission-nudge="1"'));
  assert.ok(homeSrc.includes('!adFreeState?.isActive && !adFreeState?.isAdFree'));
});

test('15. Watch-Party referral bonus awards tiered 7d/10d/14d days with server verification and ReferralModal summary', async () => {
  const {
    resolveWatchPartyReferralBonusDays,
    resolveWatchPartyRewardType,
    formatWatchPartyBonusReason,
  } = await import('../server/referralPolicy.ts');

  assert.equal(resolveWatchPartyReferralBonusDays(1), 7);
  assert.equal(resolveWatchPartyReferralBonusDays(2), 7);
  assert.equal(resolveWatchPartyReferralBonusDays(6), 10);
  assert.equal(resolveWatchPartyReferralBonusDays(12), 14);
  assert.equal(resolveWatchPartyRewardType(10), '1_WEEK_VIP');
  assert.equal(resolveWatchPartyRewardType(14), '1_MONTH_VIP');
  assert.match(formatWatchPartyBonusReason('dev_abc123', 12, 14), /\+14 Days VIP/);

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('/api/referrals/record-vip-activation'));
  assert.ok(serverSrc.includes('vip_verification_required'));
  assert.ok(serverSrc.includes('watchPartyBonusDays'));
  assert.ok(serverSrc.includes('seasonalReferralVipCount'));

  const referralLibSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'referral.ts'), 'utf8');
  assert.ok(referralLibSrc.includes('reportReferredVipActivation'));
  assert.ok(referralLibSrc.includes('/api/referrals/record-vip-activation'));

  const referralModalSrc = fs.readFileSync(
    path.join(process.cwd(), 'src', 'components', 'ReferralModal.tsx'),
    'utf8'
  );
  assert.ok(referralModalSrc.includes('data-watch-party-referral="1"'));
  assert.ok(referralModalSrc.includes('+10 Days'));
  assert.ok(referralModalSrc.includes('+14 Days'));
});

test('16. 48-hour VIP renewal window surfaces 1-click shortcuts in TopHeader and PremiumModal Redeem tab only for paid VIP', async () => {
  const {
    VIP_RENEWAL_WINDOW_SECONDS,
    getPaidVipRenewalReminderState,
  } = await import('../src/lib/rewardEntitlement.ts');

  assert.equal(VIP_RENEWAL_WINDOW_SECONDS, 48 * 3600);

  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const in36HoursIso = new Date(nowMs + 36 * 3600 * 1000).toISOString();
  const in60HoursIso = new Date(nowMs + 60 * 3600 * 1000).toISOString();

  // Paid VIP expiring in 36h triggers the 48h window
  const active36h = getPaidVipRenewalReminderState({
    adFreeState: { isActive: true, code: 'MRS-6M-ABCD-EFGH-IJKL', expiryDate: in36HoursIso, durationMonths: 6 },
    userTier: 'vip',
    nowMs,
  });
  assert.equal(active36h.shouldShow, true);
  assert.equal(active36h.isWithinRenewalWindow, true);
  assert.equal(active36h.suggestedRenewalMonths, 6);

  // Dismissed banner hides banner (shouldShow=false) while keeping 48h shortcut state true
  const dismissed36h = getPaidVipRenewalReminderState({
    adFreeState: { isActive: true, code: 'MRS-12M-ABCD-EFGH-IJKL', expiryDate: in36HoursIso, durationMonths: 12 },
    userTier: 'vip',
    dismissedExpiry: in36HoursIso,
    nowMs,
  });
  assert.equal(dismissed36h.shouldShow, false);
  assert.equal(dismissed36h.isWithinRenewalWindow, true);
  assert.equal(dismissed36h.suggestedRenewalMonths, 12);

  // Beyond 48h does not trigger renewal reminder
  const far60h = getPaidVipRenewalReminderState({
    adFreeState: { isActive: true, code: 'MRS-1M-ABCD-EFGH-IJKL', expiryDate: in60HoursIso, durationMonths: 1 },
    userTier: 'vip',
    nowMs,
  });
  assert.equal(far60h.shouldShow, false);
  assert.equal(far60h.isWithinRenewalWindow, false);

  // Temporary 1h reward users NEVER see paid renewal reminders
  const tempReward = getPaidVipRenewalReminderState({
    adFreeState: { isActive: true, code: 'REWARD-1H-XYZ', expiryDate: in36HoursIso, durationMonths: 0 },
    cachedEntitlement: { kind: 'reward', plan: 'reward1h', expiresAt: in36HoursIso },
    userTier: 'reward',
    nowMs,
  });
  assert.equal(tempReward.shouldShow, false);
  assert.equal(tempReward.isWithinRenewalWindow, false);

  const headerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'TopHeader.tsx'), 'utf8');
  assert.ok(headerSrc.includes('data-header-renewal-shortcut="1"'));
  assert.ok(headerSrc.includes('!vipCountdown.isTemporary'));

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-redeem-renewal-shortcut="1"'));
  assert.ok(premiumSrc.includes('48h Renewal Window'));
  assert.ok(premiumSrc.includes('reportReferredVipActivation'));
});

test('17. Family Dual-Screen Upgrade prompt renders on device_limit and parseVipDeepLink handles #vip-6m and #vip-12m', async () => {
  const { parseVipDeepLink } = await import('../src/lib/codes.ts');

  const link6m = parseVipDeepLink('', '#vip-6m', '/');
  assert.equal(link6m.shouldOpen, true);
  assert.equal(link6m.tab, 'packages');
  assert.equal(link6m.months, 6);

  const link12mWithEmail = parseVipDeepLink('?vipTab=packages&months=12&email=fan@example.com', '#vip-12m', '/');
  assert.equal(link12mWithEmail.shouldOpen, true);
  assert.equal(link12mWithEmail.tab, 'packages');
  assert.equal(link12mWithEmail.months, 12);
  assert.equal(link12mWithEmail.email, 'fan@example.com');

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-family-dual-screen-upgrade="1"'));
  assert.ok(premiumSrc.includes('Family Dual-Screen Upgrade'));
  assert.ok(premiumSrc.includes('Upgrade 6M VIP · Save 50 TK'));
  assert.ok(premiumSrc.includes('Add 12M (-100 TK)'));
  assert.ok(premiumSrc.includes('family_dual_screen_upgrade_click'));
});

test('18. Tournament-week early-bird email reminders target expired VIPs, skip active VIPs, deduplicate within 14d, and wire admin/cron routes', async () => {
  const { run, all } = await import('../server/mrs-iptv-backend/src/db.js');
  const {
    renderTournamentEarlyBirdEmail,
    queueTournamentEarlyBirdEmails,
  } = await import('../server/mrs-iptv-backend/src/mailer.js');

  const tag = `t18_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const expiredEmail = `${tag}_expired@example.com`;
  const activeEmail = `${tag}_active@example.com`;
  const expiredUserId = `usr_${tag}_exp`;
  const activeUserId = `usr_${tag}_act`;

  const mailContent = renderTournamentEarlyBirdEmail({
    email: expiredEmail,
    tournamentName: 'BPL Cricket Finals',
    previousPlanLabel: 'VIP Pass (6 Months)',
    siteUrl: 'https://mrstv.app',
  });
  assert.ok(mailContent.renew6mUrl.includes('#vip-6m'));
  assert.ok(mailContent.text.includes('https://mrstv.app/#vip-6m'));
  assert.ok(mailContent.html.includes(encodeURIComponent(expiredEmail)));

  const nowMs = Date.now();
  const createdIso = new Date(nowMs - 40 * 86_400_000).toISOString();
  const expiredEndIso = new Date(nowMs - 5 * 86_400_000).toISOString();
  const activeEndIso = new Date(nowMs + 10 * 86_400_000).toISOString();

  try {
    run(`INSERT INTO users(id, email, role, status, created_at) VALUES (?, ?, 'customer', 'active', ?)`, expiredUserId, expiredEmail, createdIso);
    run(`INSERT INTO users(id, email, role, status, created_at) VALUES (?, ?, 'customer', 'active', ?)`, activeUserId, activeEmail, createdIso);

    run(
      `INSERT INTO entitlements(user_id, order_id, code_id, plan, active, device_limit, starts_at, ends_at, created_at)
       VALUES (?, 0, NULL, '6m', 0, 2, ?, ?, ?)`,
      expiredUserId,
      createdIso,
      expiredEndIso,
      createdIso
    );
    run(
      `INSERT INTO entitlements(user_id, order_id, code_id, plan, active, device_limit, starts_at, ends_at, created_at)
       VALUES (?, 0, NULL, '12m', 1, 2, ?, ?, ?)`,
      activeUserId,
      createdIso,
      activeEndIso,
      createdIso
    );

    const firstPass = queueTournamentEarlyBirdEmails({
      tournamentName: 'BPL Cricket Finals',
      windowDays: 30,
      cooldownDays: 14,
      maxRecipients: 200,
    });
    assert.ok(firstPass.recipients.includes(expiredEmail));
    assert.ok(!firstPass.recipients.includes(activeEmail));

    const outboxRows = all(
      `SELECT id, to_email, mail_kind, text_body FROM email_outbox WHERE to_email IN (?, ?)`,
      expiredEmail,
      activeEmail
    );
    assert.equal(outboxRows.length, 1);
    assert.equal(outboxRows[0].to_email, expiredEmail);
    assert.equal(outboxRows[0].mail_kind, 'tournament_early_bird');
    assert.ok(String(outboxRows[0].text_body || '').includes('#vip-6m'));

    // Second pass within 14 days must skip the recently emailed user
    const secondPass = queueTournamentEarlyBirdEmails({
      tournamentName: 'BPL Cricket Finals',
      windowDays: 30,
      cooldownDays: 14,
      maxRecipients: 200,
    });
    assert.ok(!secondPass.recipients.includes(expiredEmail));
    assert.ok(secondPass.skippedCooldownCount >= 1);
  } finally {
    run(`DELETE FROM email_outbox WHERE to_email IN (?, ?)`, expiredEmail, activeEmail);
    run(`DELETE FROM audit_log WHERE detail LIKE ? OR detail LIKE ?`, `%${expiredUserId}%`, `%${activeUserId}%`);
    run(`DELETE FROM entitlements WHERE user_id IN (?, ?)`, expiredUserId, activeUserId);
    run(`DELETE FROM users WHERE id IN (?, ?)`, expiredUserId, activeUserId);
  }

  const paymentRouterSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'paymentRouter.ts'), 'utf8');
  assert.ok(paymentRouterSrc.includes('/tournament-reminders/queue'));

  const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes('queueTournamentEarlyBirdEmails'));

  const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'AdminDashboardView.tsx'), 'utf8');
  assert.ok(adminSrc.includes('data-tournament-early-bird-trigger="1"'));
  assert.ok(adminSrc.includes('/api/admin/tournament-reminders/queue'));
});

test('19. Regional payment quick-fill persists non-sensitive preferences, excludes TrxID/screenshots, and clears cleanly', async () => {
  const {
    CHECKOUT_PREFS_STORAGE_KEY,
    loadCheckoutPrefs,
    saveCheckoutPrefs,
    clearCheckoutPrefs,
    normalizePaymentChannelForCurrency,
  } = await import('../src/lib/checkoutPrefs.ts');

  const backing = new Map<string, string>();
  const mockStorage: Storage = {
    get length() { return backing.size; },
    clear() { backing.clear(); },
    getItem(k: string) { return backing.get(k) ?? null; },
    key(i: number) { return Array.from(backing.keys())[i] ?? null; },
    removeItem(k: string) { backing.delete(k); },
    setItem(k: string, v: string) { backing.set(k, String(v)); },
  };

  assert.equal(normalizePaymentChannelForCurrency('bd', 'skrill'), 'bkash');
  assert.equal(normalizePaymentChannelForCurrency('intl', 'nagad'), 'binance');
  assert.equal(normalizePaymentChannelForCurrency('intl', 'payoneer'), 'payoneer');

  const saved = saveCheckoutPrefs(
    {
      currencyTab: 'bd',
      paymentChannel: 'nagad',
      customerName: 'Tariq Hasan',
      email: 'tariq@example.com',
      mobileOrWhatsapp: '+8801711223344',
      // Simulate accidental sensitive fields that must never be stored
      ...({ transactionId: 'SECRET_TRX_999', screenshotImage: 'data:image/png;base64,ABC' } as any),
    },
    mockStorage
  );
  assert.ok(saved);
  const rawStored = backing.get(CHECKOUT_PREFS_STORAGE_KEY) || '';
  assert.ok(!rawStored.includes('SECRET_TRX_999'));
  assert.ok(!rawStored.includes('screenshotImage'));

  const loaded = loadCheckoutPrefs(mockStorage);
  assert.ok(loaded);
  assert.equal(loaded?.currencyTab, 'bd');
  assert.equal(loaded?.paymentChannel, 'nagad');
  assert.equal(loaded?.customerName, 'Tariq Hasan');
  assert.equal(loaded?.email, 'tariq@example.com');
  assert.equal(loaded?.mobileOrWhatsapp, '+8801711223344');

  clearCheckoutPrefs(mockStorage);
  assert.equal(loadCheckoutPrefs(mockStorage), null);

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-quick-fill-banner="1"'));
  assert.ok(premiumSrc.includes('data-clear-checkout-prefs="1"'));
  assert.ok(premiumSrc.includes('loadCheckoutPrefs'));
  assert.ok(premiumSrc.includes('saveCheckoutPrefs'));
  assert.ok(premiumSrc.includes('clearCheckoutPrefs'));
});

test('20. Live payment ledger auto-claim proof activates verified orders without leaking raw VIP codes on GET endpoints', async () => {
  const { run, get } = await import('../server/mrs-iptv-backend/src/db.js');
  const { randomCode } = await import('../server/mrs-iptv-backend/src/codes.js');
  const { publicOrder } = await import('../server/mrs-iptv-backend/src/orders.js');
  const { computeOrderClaimProof, claimVerifiedOrderPass } = await import('../server/mrs-iptv-backend/src/redeem.js');

  const tag = `t20_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const publicId = `MRS-T20-${tag.toUpperCase().slice(-6)}`;
  const email = `${tag}@example.com`;
  const testCode = randomCode('6m');
  const deviceId = `device_${tag}_1234567890abcdef`;
  const createdAt = new Date().toISOString();

  let codeId = 0;
  let orderId = 0;

  try {
    const codeInsert = run(
      `INSERT INTO codes(code, plan, status, issued_at, created_at)
       VALUES (?, '6m', 'issued', ?, ?)`,
      testCode,
      createdAt,
      createdAt
    );
    codeId = Number(codeInsert.lastInsertRowid);

    const orderInsert = run(
      `INSERT INTO orders(public_id, status, plan, region, channel, currency, expected_minor, customer_name, email, phone, trx_id, trx_kind, code_id, verification_method, created_at, updated_at, verified_at)
       VALUES (?, 'verified', '6m', 'BD', 'bkash', 'BDT', 61000, 'Test Buyer', ?, '+8801711000222', ?, 'bkash_trx', ?, 'ledger_test', ?, ?, ?)`,
      publicId,
      email,
      `TRX${Date.now().toString(36).toUpperCase()}`,
      codeId,
      createdAt,
      createdAt,
      createdAt
    );
    orderId = Number(orderInsert.lastInsertRowid);
    run('UPDATE codes SET order_id=? WHERE id=?', orderId, codeId);

    const orderRow = get('SELECT * FROM orders WHERE id=?', orderId);
    const pub = publicOrder(orderRow);
    assert.equal(pub.readyForInstantClaim, true);
    assert.ok(!JSON.stringify(pub).includes(testCode), 'publicOrder must never leak raw VIP codes');

    const claimSecret = computeOrderClaimProof(orderRow);
    assert.ok(claimSecret && claimSecret.length >= 32);

    const badRes = claimVerifiedOrderPass({
      orderId: publicId,
      claimSecret: '0'.repeat(64),
      deviceId,
      deviceLabel: 'Test Browser',
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.status, 403);
    assert.equal(badRes.code, 'invalid_claim_secret');

    const goodRes = claimVerifiedOrderPass({
      orderId: publicId,
      claimSecret,
      deviceId,
      deviceLabel: 'Test Browser',
    });
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.instantClaim, true);
    assert.equal(goodRes.orderId, publicId);
    assert.ok(typeof goodRes.token === 'string' && goodRes.token.length > 20);
  } finally {
    const userRow = get('SELECT id FROM users WHERE email=?', email);
    if (orderId) {
      run(`DELETE FROM audit_log WHERE detail LIKE ? OR order_id = ?`, `%${tag}%`, orderId);
    }
    if (userRow?.id) {
      run(
        `DELETE FROM devices WHERE entitlement_id IN (SELECT id FROM entitlements WHERE user_id=?) OR code_id=?`,
        userRow.id,
        codeId
      );
      run(`DELETE FROM entitlements WHERE user_id=?`, userRow.id);
      run(`DELETE FROM users WHERE id=?`, userRow.id);
    }
    if (orderId) run(`DELETE FROM orders WHERE id=?`, orderId);
    if (codeId) run(`DELETE FROM codes WHERE id=?`, codeId);
  }

  const routerSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'paymentRouter.ts'), 'utf8');
  assert.ok(routerSrc.includes('/orders/:id/activate-verified'));
  assert.ok(routerSrc.includes('computeOrderClaimProof'));

  const sdkSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'mrsVip.ts'), 'utf8');
  assert.ok(sdkSrc.includes('claimVerifiedOrder'));
  assert.ok(sdkSrc.includes('hasOrderClaimSecret'));

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-live-ledger-autoclaim-toast="1"'));
  assert.ok(premiumSrc.includes('data-instant-claim-vip-btn="1"'));
  assert.ok(premiumSrc.includes('Activate VIP Now'));
});

test('21. Smart channel-outage failover tip targets only free/daily users on sports channels after repeated stalls', async () => {
  const { shouldShowSportsFailoverVipTip } = await import('../src/lib/channelVip.ts');

  const sportsCh = {
    id: 'sp-fail-1',
    name: 'T Sports HD',
    category: 'Sports',
    currentProgram: 'BPL T20 Live: Dhaka vs Comilla',
  };
  const newsCh = {
    id: 'news-fail-1',
    name: 'Somoy TV',
    category: 'News',
    currentProgram: 'Evening Bulletin',
  };

  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 1,
      isVip: false,
      isFreeMode: true,
      userTier: 'none',
    }),
    false
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: newsCh,
      failoverCount: 4,
      isVip: false,
      isFreeMode: true,
      userTier: 'none',
    }),
    false
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 3,
      isVip: true,
      isFreeMode: true,
      userTier: 'vip',
    }),
    false
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 3,
      isVip: false,
      isFreeMode: true,
      userTier: 'reward',
    }),
    false
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 3,
      isVip: false,
      isFreeMode: true,
      userTier: 'none',
      dismissed: true,
    }),
    false
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 2,
      isVip: false,
      isFreeMode: true,
      userTier: 'none',
    }),
    true
  );
  assert.equal(
    shouldShowSportsFailoverVipTip({
      channel: sportsCh,
      failoverCount: 3,
      isVip: false,
      isFreeMode: true,
      userTier: 'daily',
    }),
    true
  );

  const playerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.ok(playerSrc.includes('shouldShowSportsFailoverVipTip'));
  assert.ok(playerSrc.includes('data-sports-failover-vip-tip="1"'));
  assert.ok(playerSrc.includes('Multi-CDN VIP Priority Routes'));
});

test('22. Group / Watch-Party bulk pass calculator computes 2-5 pass pricing and WhatsApp inquiry URL', async () => {
  const { calculateGroupBulkPassQuote, buildBulkPassWhatsAppUrl } = await import('../src/lib/checkoutPrefs.ts');

  const q2 = calculateGroupBulkPassQuote({ passCount: 2, months: 6, currencyTab: 'bd' });
  assert.equal(q2.passCount, 2);
  assert.equal(q2.totalDevices, 4);
  assert.equal(q2.totalPriceLabel, '1,220 TK');
  assert.equal(q2.totalSavingsTk, 100);
  assert.equal(q2.totalSavingsLabel, 'Save 100 TK');

  const q5 = calculateGroupBulkPassQuote({ passCount: 5, months: 12, currencyTab: 'bd' });
  assert.equal(q5.passCount, 5);
  assert.equal(q5.totalDevices, 10);
  assert.equal(q5.totalPriceLabel, '6,100 TK');
  assert.equal(q5.totalSavingsTk, 500);

  const qIntl = calculateGroupBulkPassQuote({ passCount: 3, months: 12, currencyTab: 'intl' });
  assert.equal(qIntl.totalDevices, 6);
  assert.equal(qIntl.totalPriceLabel, '$36');
  assert.equal(qIntl.totalSavingsTk, 300);

  const waUrl = buildBulkPassWhatsAppUrl({
    whatsappPhone: '+8801810853282',
    passCount: 4,
    months: 12,
    currencyTab: 'bd',
    email: 'group@example.com',
  });
  assert.ok(waUrl.startsWith('https://wa.me/8801810853282?text='));
  const decoded = decodeURIComponent(waUrl.split('?text=')[1] || '');
  assert.ok(decoded.includes('4 passes'));
  assert.ok(decoded.includes('8 devices'));
  assert.ok(decoded.includes('Save 400 TK'));
  assert.ok(decoded.includes('group@example.com'));

  const premiumSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'PremiumModal.tsx'), 'utf8');
  assert.ok(premiumSrc.includes('data-group-bulk-calculator="1"'));
  assert.ok(premiumSrc.includes('calculateGroupBulkPassQuote'));
  assert.ok(premiumSrc.includes('buildBulkPassWhatsAppUrl'));
  assert.ok(premiumSrc.includes('Inquire Bulk Order on WhatsApp'));
});

test('23. Proxy & pipeline HTTP cleanup cancels unread/redirect bodies and aborts stalled or disconnected streams', async () => {
  const http = await import('node:http');
  const { fetchLimited } = await import('../server/livecheck/checker.ts');
  const { safeFetchWithSsrfGuard } = await import('../server/security.ts');

  const openSockets = new Set<any>();
  let slowStreamClosed = false;
  let redirectHits = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect-hop') {
      redirectHits += 1;
      res.writeHead(302, { Location: '/final-ok' });
      res.end('redirecting body payload that must be cancelled');
      return;
    }
    if (req.url === '/final-ok') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url === '/bad-redirect') {
      res.writeHead(302, { Location: 'http://[::1' });
      res.end('malformed redirect body');
      return;
    }
    if (req.url === '/slow-stream') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(1024, 0x47));
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(Buffer.alloc(1024, 0x47));
        }
      }, 40);
      req.on('close', () => {
        clearInterval(iv);
        slowStreamClosed = true;
      });
      res.on('close', () => {
        clearInterval(iv);
        slowStreamClosed = true;
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  srv.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Redirect body cancellation & hop resolution
    const hopRes = await safeFetchWithSsrfGuard(`${baseUrl}/redirect-hop`, { allowPrivate: true });
    assert.equal(hopRes.status, 200);
    assert.equal(await hopRes.text(), 'ok');
    assert.equal(redirectHits, 1);

    // 2. Malformed redirect cancels body before throwing
    await assert.rejects(
      () => safeFetchWithSsrfGuard(`${baseUrl}/bad-redirect`, { allowPrivate: true })
    );

    // 3. Stalled/infinite stream stops cleanly at maxBytes and closes upstream socket
    const limitedRes = await fetchLimited(`${baseUrl}/slow-stream`, {
      timeoutMs: 2500,
      maxBytes: 2048,
      allowPrivate: true,
    });
    assert.equal(limitedRes.status, 200);
    assert.ok(limitedRes.body.length >= 1024);

    // Give TCP FIN a moment to settle
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(slowStreamClosed, true);

    // 4. Static checks confirming proxy disconnect abort & reader.releaseLock / body.cancel hardening
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const checkerSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'livecheck', 'checker.ts'), 'utf8');
    const m3uCheckerSrc = fs.readFileSync(path.join(process.cwd(), 'server', 'm3uChecker.ts'), 'utf8');

    assert.ok(serverSrc.includes('responseController?.abort()'));
    assert.ok(serverSrc.includes('detachDisconnectListeners()'));
    assert.ok(checkerSrc.includes('reader.releaseLock()'));
    assert.ok(m3uCheckerSrc.includes('await res.body?.cancel().catch'));
  } finally {
    for (const sock of openSockets) {
      try { sock.destroy(); } catch {}
    }
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});


