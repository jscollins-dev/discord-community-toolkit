import type { BoostPeriod, Effect, EventContext, MemberBoostState, MemberLeft, MemberUpdated, ReadPort, Snowflake } from '@dctk/core';
import type { RecognitionConfig } from './config.js';

/** A boost is thanked only if it was received this soon after it started; an older one (seen late) is recorded without a post. */
export const RECENT_BOOST_MS = 15 * 60_000;

export const boostThanksText = (userId: Snowflake): string => `Thanks for boosting the server, <@${userId}>.`;

/** What the boost handlers need: config, clock (reconciliation's check time), and the open-period reads. */
export type BoostContext = Pick<EventContext<RecognitionConfig>, 'config' | 'clock'> & {
  readonly read: Pick<ReadPort, 'openBoostPeriod' | 'openBoostPeriods'>;
};

/** One boost period's keys: guild, member and the boost's start, so a replay of the same boost writes and posts nothing new. */
const periodKey = (guildId: Snowflake, userId: Snowflake, startedAt: Date) => `recognition:boost:${guildId}:${userId}:${startedAt.getTime()}`;

/**
 * Boost recognition, from member updates and leaves. Returns effects to execute with origin 'automated', so
 * pause-automation and full-stop skip them all (posts and records); the next member update records the boost again
 * from Discord's premium_since, and posts only if it is still recent.
 *
 * - Boosting, nothing open: open a period at premiumSince. Thank the member in the boosts channel only if the update
 *   was received within RECENT_BOOST_MS of premiumSince (an existing booster first seen on a later update, or a
 *   catch-up after a pause, is recorded silently). The post depends on this event opening the period, so one period
 *   gets one post.
 * - Boosting, a period open with an older start: the old boost lapsed and a new one began. Close the old at the new
 *   start (the latest it can have ended), open the new (same post rule). A start not newer than the open one is the
 *   same boost or a stale event, and changes nothing.
 * - Not boosting with a period open, or the member left: close it at the event's receipt time, unless the event was
 *   received before the open period started (a stale event about an earlier boost).
 */
export async function handleBoostEvent(event: MemberUpdated | MemberLeft, ctx: BoostContext): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  const open = await ctx.read.openBoostPeriod(event.guildId, event.userId);
  const state: MemberBoostState = event.kind === 'member.left' ? { inGuild: false } : { inGuild: true, premiumSince: event.premiumSince };
  return boostEffects(ctx.config, event.guildId, event.userId, open, state, event.receivedAt, true);
}

/** Reads a member's boost state from Discord now; undefined when it could not be read. */
export type BoostLookup = (guildId: Snowflake, userId: Snowflake) => Promise<MemberBoostState | undefined>;

/**
 * After a fresh Gateway session (not a resume), the events missed while the bot was away are gone. Checks each open
 * period against Discord: a member who left or stopped boosting is closed at the check time, and one boosting since
 * a newer start is closed at that start and the new boost opened. Silent: reconciliation never thanks anyone. A
 * member whose state could not be read is left as it is. Automated like the rest, so the kill switch and dry-run apply.
 */
export async function reconcileBoostPeriods(guildId: Snowflake, ctx: BoostContext & { readonly lookup: BoostLookup }): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  const effects: Effect[] = [];
  for (const open of await ctx.read.openBoostPeriods(guildId)) {
    const state = await ctx.lookup(guildId, open.userId);
    if (state) effects.push(...boostEffects(ctx.config, guildId, open.userId, open, state, ctx.clock.now(), false));
  }
  return effects;
}

export interface BoostRecognitionDeps extends BoostContext {
  readonly lookup: BoostLookup;
  /** Executes the effects with origin 'automated'. */
  readonly run: (effects: readonly Effect[]) => Promise<void>;
}

/**
 * Gateway handlers for boost recognition. Events and the reconciliation after a fresh session run one at a time, in
 * the order received, so each is planned against what the one before it stored.
 */
export function createBoostRecognition(deps: BoostRecognitionDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (plan: () => Promise<readonly Effect[]>): Promise<void> => {
    const next = chain.then(async () => deps.run(await plan()));
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    onMemberUpdated: (event: MemberUpdated) => enqueue(() => handleBoostEvent(event, deps)),
    onMemberLeft: (event: MemberLeft) => enqueue(() => handleBoostEvent(event, deps)),
    onSessionStarted: () => enqueue(() => reconcileBoostPeriods(deps.config.guildId, deps)),
  };
}

function boostEffects(
  config: RecognitionConfig,
  guildId: Snowflake,
  userId: Snowflake,
  open: BoostPeriod | undefined,
  state: MemberBoostState,
  at: Date,
  thank: boolean,
): Effect[] {
  const premiumSince = state.inGuild ? state.premiumSince : null;
  if (open) {
    // The same boost again, or a stale start from before the open one: nothing changes.
    if (premiumSince && premiumSince.getTime() <= open.startedAt.getTime()) return [];
    // An end received before the open period began is about an earlier boost.
    if (!premiumSince && at.getTime() < open.startedAt.getTime()) return [];
  }

  const effects: Effect[] = [];
  let endKey: string | undefined;
  if (open) {
    endKey = `${periodKey(guildId, userId, open.startedAt)}:end`;
    effects.push({
      kind: 'endBoostPeriod',
      idempotencyKey: endKey,
      reason: !state.inGuild ? 'Booster left the server' : premiumSince ? 'Server boost restarted' : 'Server boost ended',
      guildId,
      userId,
      startedAt: open.startedAt,
      // A missed end, revealed by a newer boost, is dated at that boost's start: the periods never overlap.
      endedAt: premiumSince ?? at,
    });
  }
  if (!premiumSince) return effects;

  const key = periodKey(guildId, userId, premiumSince);
  effects.push({
    kind: 'startBoostPeriod',
    idempotencyKey: `${key}:start`,
    reason: 'Server boost started',
    // Opened only once the old period is closed.
    ...(endKey ? { dependsOn: endKey } : {}),
    guildId,
    userId,
    startedAt: premiumSince,
  });
  const channelId = config.modules.recognition.boosts.channelId;
  // A boost dated after its receipt (clock skew) counts as recent.
  if (thank && channelId !== undefined && at.getTime() - premiumSince.getTime() <= RECENT_BOOST_MS) {
    const text = boostThanksText(userId);
    effects.push({
      kind: 'sendChannelMessage',
      idempotencyKey: `${key}:thanks`,
      reason: 'Thank a new server booster',
      dependsOn: `${key}:start`,
      guildId,
      channelId,
      text,
      dryRunLog: { channelId: config.channels.modLog, summary: `Booster thank-you, not posted in <#${channelId}>: ${text}` },
    });
  }
  return effects;
}
