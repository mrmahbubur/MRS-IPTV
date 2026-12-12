import { Channel } from '../types';
import { getExactChannelCategory } from './channelCategorizer';

const MAJOR_MATCH_PATTERN =
  /\b(sports?|cricket|football|soccer|ipl|bpl|psl|cpl|bbl|t20|odi|test match|world cup|wc event|champions league|premier league|la liga|serie a|bundesliga|europa|f1|formula 1|ufc|nba|tennis|grand slam|match|vs\.?|t sports|star sports|sony sports|ten sports|ptv sports|willow|bein|espn|fox sports|euro ?sport|sky sports|dazn)\b/i;

export function isVipChannel(channel: Partial<Channel> | null | undefined): boolean {
  if (!channel) return false;
  return Boolean(channel.vipOnly || channel.isVipOnly || channel.requiresVip);
}

export function isMajorMatchChannel(channel: Partial<Channel> | null | undefined): boolean {
  if (!channel) return false;
  if (
    channel.matchSnippet &&
    Boolean(
      channel.matchSnippet.teams ||
        channel.matchSnippet.score ||
        channel.matchSnippet.eventStage
    )
  ) {
    return true;
  }

  const exactCat = getExactChannelCategory(channel as Channel);
  if (exactCat === 'Sports' || exactCat === "Recent WC Event's") {
    return true;
  }

  const haystack = [
    channel.name || '',
    channel.category || '',
    channel.currentProgram || '',
    channel.nextProgram || '',
  ].join(' ');

  return MAJOR_MATCH_PATTERN.test(haystack);
}

export type RewardPromptTriggerReason = 'vip_channel' | 'major_match_finished' | 'initial_load';

export interface RewardPromptEligibilityOptions {
  reason: RewardPromptTriggerReason;
  isFreeMode: boolean;
  isVipActive: boolean;
  rewardAvailable: boolean;
  cooldownActive?: boolean;
  watchedMs?: number;
  minMatchWatchMs?: number;
  channel?: Partial<Channel> | null;
}

/**
 * Ensures the optional 1-hour free VIP rewarded prompt only triggers when a user
 * taps a locked VIP channel or finishes watching a major match — never on initial app load.
 */
export function canPromptRewardedVipOnEvent(opts: RewardPromptEligibilityOptions): boolean {
  if (opts.reason === 'initial_load') return false;
  if (!opts.isFreeMode || opts.isVipActive || !opts.rewardAvailable || opts.cooldownActive) {
    return false;
  }
  if (opts.reason === 'vip_channel') {
    return isVipChannel(opts.channel);
  }
  if (opts.reason === 'major_match_finished') {
    const minWatch = typeof opts.minMatchWatchMs === 'number' ? opts.minMatchWatchMs : 15_000;
    const watched = typeof opts.watchedMs === 'number' ? opts.watchedMs : 0;
    return isMajorMatchChannel(opts.channel) && watched >= minWatch;
  }
  return false;
}

export interface SportsMatchTeaser {
  isLiveSports: boolean;
  matchTitle: string | null;
  statusBadge: string | null;
  venue: string | null;
  eventStage: string | null;
}

/**
 * Extracts a concise live match title & metadata for high-demand sports/match VIP lock cards.
 */
export function getSportsMatchTeaser(
  channel: Partial<Channel> | null | undefined
): SportsMatchTeaser {
  if (!channel) {
    return {
      isLiveSports: false,
      matchTitle: null,
      statusBadge: null,
      venue: null,
      eventStage: null,
    };
  }

  const isLiveSports = isMajorMatchChannel(channel);
  const snippet = channel.matchSnippet;

  const teams = typeof snippet?.teams === 'string' ? snippet.teams.trim() : '';
  const score = typeof snippet?.score === 'string' ? snippet.score.trim() : '';
  const eventStage = typeof snippet?.eventStage === 'string' ? snippet.eventStage.trim() : '';
  const venue = typeof snippet?.venue === 'string' ? snippet.venue.trim() : '';
  const statusBadge =
    typeof snippet?.statusBadge === 'string' && snippet.statusBadge.trim()
      ? snippet.statusBadge.trim()
      : isLiveSports
        ? 'LIVE MATCH'
        : null;

  const currentProgram = typeof channel.currentProgram === 'string' ? channel.currentProgram.trim() : '';
  const channelName = typeof channel.name === 'string' ? channel.name.trim() : '';

  let matchTitle: string | null = null;
  if (teams) {
    matchTitle = score ? `${teams} (${score})` : eventStage ? `${teams} · ${eventStage}` : teams;
  } else if (currentProgram) {
    matchTitle = currentProgram;
  } else if (isLiveSports && channelName) {
    matchTitle = channelName;
  }

  return {
    isLiveSports,
    matchTitle,
    statusBadge,
    venue: venue || null,
    eventStage: eventStage || null,
  };
}

export interface PreKickoffMatchHighlight {
  channel: Channel;
  matchTitle: string;
  statusLabel: 'Live now' | 'Up next';
  isLiveNow: boolean;
  teaserBadge: string;
  nextHeadline: string | null;
}

/**
 * Picks the highest-signal live or pre-kickoff cricket/football match channel
 * for surfacing the optional 1-hour ad-free VIP reward highlight to free viewers.
 */
export function getPreKickoffMatchHighlight(
  channels: Channel[] | null | undefined
): PreKickoffMatchHighlight | null {
  if (!Array.isArray(channels) || channels.length === 0) return null;

  let best: { score: number; entry: PreKickoffMatchHighlight } | null = null;
  for (const ch of channels) {
    if (!ch || !isMajorMatchChannel(ch)) continue;
    const teaser = getSportsMatchTeaser(ch);
    const hasSnippet = Boolean(
      ch.matchSnippet?.teams || ch.matchSnippet?.score || ch.matchSnippet?.eventStage
    );
    const currentProg = typeof ch.currentProgram === 'string' ? ch.currentProgram.trim() : '';
    const nextProg = typeof ch.nextProgram === 'string' ? ch.nextProgram.trim() : '';
    const combinedText = `${ch.name || ''} ${currentProg} ${nextProg}`;
    const isPreKickoff = /\b(up next|kick\s?-?off|starting soon|pre-?show|toss|preview)\b/i.test(
      `${nextProg} ${currentProg}`
    );
    const isCricketOrFootball = /\b(cricket|ipl|bpl|psl|t20|odi|test|world cup|football|soccer|champions league|premier league|la liga|vs\.?|t sports|star sports|willow|sony sports)\b/i.test(
      combinedText
    );
    const isLiveNow = Boolean(ch.matchSnippet?.score || currentProg) && !isPreKickoff;
    let score = 0;
    if (hasSnippet) score += 40;
    if (isCricketOrFootball) score += 25;
    if (currentProg) score += 15;
    if (nextProg) score += 10;
    if (isPreKickoff) score += 12;

    const matchTitle =
      teaser.matchTitle ||
      currentProg ||
      nextProg ||
      ch.name;
    const entry: PreKickoffMatchHighlight = {
      channel: ch,
      matchTitle,
      statusLabel: isLiveNow ? 'Live now' : 'Up next',
      isLiveNow,
      teaserBadge: teaser.statusBadge || (isLiveNow ? 'LIVE MATCH' : 'KICKOFF SOON'),
      nextHeadline: nextProg || null,
    };
    if (!best || score > best.score) {
      best = { score, entry };
    }
  }
  return best?.entry || null;
}

const REWARD_SESSION_SWITCHES_KEY = 'mrs_reward_session_switches';

export function getRewardChannelSwitchCount(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(REWARD_SESSION_SWITCHES_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function recordRewardChannelSwitch(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const next = Math.min(999, getRewardChannelSwitchCount() + 1);
    window.localStorage.setItem(REWARD_SESSION_SWITCHES_KEY, String(next));
    return next;
  } catch {
    return 0;
  }
}

export function clearRewardChannelSwitchCount(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(REWARD_SESSION_SWITCHES_KEY);
  } catch {}
}

export interface RegionalTournamentHighlight {
  tournamentName: string;
  isMajorFinal: boolean;
  sportsChannelCount: number;
  headline: string;
  channels: { id: string; name: string }[];
  recommendedBundles: [
    { months: 6; label: string; savingsLabel: string; bdPrice: string; usdPrice: string },
    { months: 12; label: string; savingsLabel: string; bdPrice: string; usdPrice: string },
  ];
}

const TOURNAMENT_DEFINITIONS: { pattern: RegExp; name: string }[] = [
  { pattern: /\b(world cup|wc event|wc\b|t20 wc|cricket world cup|fifa world cup)\b/i, name: 'World Cup Live' },
  { pattern: /\b(bpl|bangladesh premier league)\b/i, name: 'BPL Cricket' },
  { pattern: /\b(ipl|indian premier league)\b/i, name: 'IPL Cricket' },
  { pattern: /\b(psl|pakistan super league)\b/i, name: 'PSL Cricket' },
  { pattern: /\b(champions league|ucl)\b/i, name: 'UEFA Champions League' },
  { pattern: /\b(premier league|epl)\b/i, name: 'Premier League' },
  { pattern: /\b(la liga|serie a|bundesliga)\b/i, name: 'European Football' },
  { pattern: /\b(asia cup|champions trophy|icc|t20|odi|test match)\b/i, name: 'International Cricket' },
];

const MAJOR_FINAL_PATTERN = /\b(final|semi-?final|quarter-?final|qualifier|eliminator|knockout|championship|trophy)\b/i;

/**
 * Derives live tournament & finals spotlight metadata strictly from loaded channels/EPG.
 * Returns null if no sports or tournament channels exist in the lineup.
 */
export function getRegionalTournamentHighlight(
  channels: Channel[] | null | undefined
): RegionalTournamentHighlight | null {
  if (!Array.isArray(channels) || channels.length === 0) return null;

  const sportsChannels: Channel[] = [];
  let matchedTournament: string | null = null;
  let isMajorFinal = false;
  let bestHeadline = '';

  for (const ch of channels) {
    if (!ch || !isMajorMatchChannel(ch)) continue;
    sportsChannels.push(ch);

    const text = [
      ch.name || '',
      ch.category || '',
      ch.currentProgram || '',
      ch.nextProgram || '',
      ch.matchSnippet?.teams || '',
      ch.matchSnippet?.eventStage || '',
    ].join(' ');

    if (!matchedTournament) {
      for (const def of TOURNAMENT_DEFINITIONS) {
        if (def.pattern.test(text)) {
          matchedTournament = def.name;
          break;
        }
      }
    }

    if (!isMajorFinal && MAJOR_FINAL_PATTERN.test(text)) {
      isMajorFinal = true;
    }

    if (!bestHeadline) {
      const teaser = getSportsMatchTeaser(ch);
      if (teaser.matchTitle) {
        bestHeadline = teaser.matchTitle;
      } else if (ch.currentProgram && ch.currentProgram !== 'No Program Found') {
        bestHeadline = ch.currentProgram;
      }
    }
  }

  if (sportsChannels.length === 0) return null;

  const tournamentName = matchedTournament || (isMajorFinal ? 'Championship Finals' : 'Live Match-Day Sports');
  const headline = bestHeadline || `${tournamentName} across ${sportsChannels.length} live sports feeds`;

  return {
    tournamentName,
    isMajorFinal,
    sportsChannelCount: sportsChannels.length,
    headline,
    channels: sportsChannels.slice(0, 3).map((c) => ({ id: c.id, name: c.name })),
    recommendedBundles: [
      { months: 6, label: '6M Tournament Pass', savingsLabel: 'Save 50 TK', bdPrice: '610 TK', usdPrice: '$6' },
      { months: 12, label: '12M Full-Season Pass', savingsLabel: 'Save 100 TK', bdPrice: '1220 TK', usdPrice: '$12' },
    ],
  };
}

const SPORTS_SWITCH_COUNT_KEY = 'mrs_sports_channel_switches';

export function getSportsChannelSwitchCount(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.sessionStorage.getItem(SPORTS_SWITCH_COUNT_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function recordSportsChannelSwitch(channel?: Partial<Channel> | null): number {
  if (typeof window === 'undefined') return 0;
  if (channel && !isMajorMatchChannel(channel)) {
    return getSportsChannelSwitchCount();
  }
  try {
    const next = Math.min(999, getSportsChannelSwitchCount() + 1);
    window.sessionStorage.setItem(SPORTS_SWITCH_COUNT_KEY, String(next));
    return next;
  } catch {
    return 0;
  }
}

export function shouldRecommendSeasonalBundle(
  channels: Channel[] | null | undefined,
  switchCount = 0
): boolean {
  const highlight = getRegionalTournamentHighlight(channels);
  if (!highlight) return false;
  return Boolean(highlight.isMajorFinal || switchCount >= 3);
}

/**
 * Recommends 12M for finals/knockouts or >= 5 sports channel switches,
 * 6M for >= 3 sports switches, or null when no seasonal optimization applies.
 */
export function getRecommendedSeasonalBundleMonths(
  channels: Channel[] | null | undefined,
  switchCount = 0
): 6 | 12 | null {
  const highlight = getRegionalTournamentHighlight(channels);
  if (!highlight) return null;
  if (highlight.isMajorFinal || switchCount >= 5) return 12;
  if (switchCount >= 3) return 6;
  return null;
}

export interface MatchIntermissionInfo {
  stageLabel: string;
  matchTitle: string;
  isCricketBreak: boolean;
  isHalftime: boolean;
}

const CRICKET_INTERMISSION_PATTERN =
  /\b(innings\s*break|tea\s*break|lunch\s*break|drinks\s*break|rain\s*delay|between\s*innings|super\s*over\s*break)\b/i;

const HALFTIME_INTERMISSION_PATTERN =
  /\b(half[- ]?time|ht\b|halftime\s*break|extra\s*time\s*break|intermission)\b/i;

/**
 * Detects genuine live match intermissions (halftime, innings/tea/lunch/drinks break, rain delay)
 * strictly from real channel EPG / matchSnippet metadata.
 */
export function detectMatchIntermission(
  channel: Partial<Channel> | null | undefined
): MatchIntermissionInfo | null {
  if (!channel || !isMajorMatchChannel(channel)) return null;

  const fields = [
    channel.matchSnippet?.eventStage || '',
    channel.matchSnippet?.statusBadge || '',
    channel.currentProgram || '',
    channel.nextProgram || '',
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  if (fields.length === 0) return null;
  const combined = fields.join(' ');

  const cricketMatch = combined.match(CRICKET_INTERMISSION_PATTERN);
  const halftimeMatch = combined.match(HALFTIME_INTERMISSION_PATTERN);

  if (!cricketMatch && !halftimeMatch) return null;

  const isCricketBreak = Boolean(cricketMatch);
  const matchedPhrase = (cricketMatch?.[0] || halftimeMatch?.[0] || '').trim();
  const stageLabel = isCricketBreak
    ? matchedPhrase
        .replace(/\bht\b/i, 'Halftime')
        .replace(/\b\w/g, (c) => c.toUpperCase())
    : 'Halftime Break';

  const teaser = getSportsMatchTeaser(channel);
  const matchTitle =
    teaser.matchTitle ||
    (channel.currentProgram && channel.currentProgram !== 'No Program Found'
      ? channel.currentProgram
      : channel.name || 'Live Match');

  return {
    stageLabel,
    matchTitle,
    isCricketBreak,
    isHalftime: !isCricketBreak,
  };
}

export interface SportsFailoverTipParams {
  channel: Partial<Channel> | null | undefined;
  failoverCount: number;
  isVip: boolean;
  isFreeMode: boolean;
  userTier: string;
  dismissed?: boolean;
}

/**
 * Determines whether to show a subtle, dismissible below-player VIP priority route tip
 * only to free/daily viewers experiencing >= 2 stream stalls or failovers on a sports channel.
 */
export function shouldShowSportsFailoverVipTip({
  channel,
  failoverCount,
  isVip,
  isFreeMode,
  userTier,
  dismissed = false,
}: SportsFailoverTipParams): boolean {
  if (!channel || !isFreeMode || isVip || dismissed) return false;
  if (userTier !== 'none' && userTier !== 'daily') return false;
  if (!isMajorMatchChannel(channel)) return false;
  return Number.isFinite(failoverCount) && failoverCount >= 2;
}
