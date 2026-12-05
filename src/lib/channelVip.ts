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
