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

