import type { Effect, EventContext, MemberLeft, MemberUpdated, ReadPort, Snowflake } from '@dctk/core';
import type { RecognitionConfig } from './config.js';

/** A boost is thanked only if it started this recently; an older one (seen late) is recorded without a post. */
export const RECENT_BOOST_MS = 15 * 60_000;

export const boostThanksText = (userId: Snowflake): string => `Thanks for boosting the server, <@${userId}>.`;

/** What the boost handler needs: config, clock, and the open-period read. */
export type BoostContext = Pick<EventContext<RecognitionConfig>, 'config' | 'clock'> & { readonly read: Pick<ReadPort, 'openBoostPeriod'> };

/** One boost period's keys: guild, member and the boost's start, so a replay of the same boost writes and posts nothing new. */
const periodKey = (guildId: Snowflake, userId: Snowflake, startedAt: Date) => `recognition:boost:${guildId}:${userId}:${startedAt.getTime()}`;

/**
 * Boost recognition, from member updates and leaves. Returns effects to execute with origin 'automated', so
 * pause-automation and full-stop skip them all (posts and records); the next member update records the boost again
 * from Discord's premium_since, and posts only if it is still recent.
 *
 * - Boosting, nothing open: open a period at premiumSince. Thank the member in the boosts channel only if
 *   premiumSince is within RECENT_BOOST_MS of now (an existing booster first seen on a later update, or a catch-up
 *   after a pause, is recorded silently). The post depends on the period being opened, so one period gets one post.
 * - Boosting, a period open with another start: the old boost lapsed and a new one began. Close the old, open the
 *   new (same post rule).
 * - Not boosting with a period open, or the member left: close it now.
 */
export async function handleBoostEvent(event: MemberUpdated | MemberLeft, ctx: BoostContext): Promise<readonly Effect[]> {
  const recognition = ctx.config.modules.recognition;
  if (!recognition.enabled) return [];
  const now = ctx.clock.now();
  const open = await ctx.read.openBoostPeriod(event.guildId, event.userId);
  const premiumSince = event.kind === 'member.updated' ? event.premiumSince : null;
  if (open && premiumSince?.getTime() === open.startedAt.getTime()) return [];

  const effects: Effect[] = [];
  let endKey: string | undefined;
  if (open) {
    endKey = `${periodKey(event.guildId, event.userId, open.startedAt)}:end`;
    effects.push({
      kind: 'endBoostPeriod',
      idempotencyKey: endKey,
      reason: event.kind === 'member.left' ? 'Booster left the server' : premiumSince ? 'Server boost restarted' : 'Server boost ended',
      guildId: event.guildId,
      userId: event.userId,
      startedAt: open.startedAt,
      endedAt: now,
    });
  }
  if (!premiumSince) return effects;

  const key = periodKey(event.guildId, event.userId, premiumSince);
  effects.push({
    kind: 'startBoostPeriod',
    idempotencyKey: `${key}:start`,
    reason: 'Server boost started',
    // Opened only once the old period is closed.
    ...(endKey ? { dependsOn: endKey } : {}),
    guildId: event.guildId,
    userId: event.userId,
    startedAt: premiumSince,
  });
  const channelId = recognition.boosts.channelId;
  // A boost dated in the future (clock skew) counts as recent.
  if (channelId !== undefined && now.getTime() - premiumSince.getTime() <= RECENT_BOOST_MS) {
    const text = boostThanksText(event.userId);
    effects.push({
      kind: 'sendChannelMessage',
      idempotencyKey: `${key}:thanks`,
      reason: 'Thank a new server booster',
      dependsOn: `${key}:start`,
      guildId: event.guildId,
      channelId,
      text,
      dryRunLog: { channelId: ctx.config.channels.modLog, summary: `Booster thank-you, not posted in <#${channelId}>: ${text}` },
    });
  }
  return effects;
}
