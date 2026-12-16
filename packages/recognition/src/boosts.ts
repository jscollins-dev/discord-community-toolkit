import type { BoostPeriod, Effect, EventContext, MemberBoostState, MemberLeft, MemberUpdated, ReadPort, Snowflake } from '@dctk/core';
import type { RecognitionConfig } from './config.js';

/** A boost is thanked only if it was received this soon after it started; an older one (seen late) is recorded without a post. */
export const RECENT_BOOST_MS = 15 * 60_000;

export const boostThanksText = (userId: Snowflake): string => `Thanks for boosting the server, <@${userId}>.`;

/** What the boost handlers need: config, clock (reconciliation's check time), and the boost period reads. */
export type BoostContext = Pick<EventContext<RecognitionConfig>, 'config' | 'clock'> & {
  readonly read: Pick<ReadPort, 'openBoostPeriod' | 'openBoostPeriods' | 'boostPeriod'>;
};

/** One boost period's keys: guild, member and the boost's start. The thank-you key is per period, so one boost is thanked at most once. */
const periodKey = (guildId: Snowflake, userId: Snowflake, startedAt: Date) => `recognition:boost:${guildId}:${userId}:${startedAt.getTime()}`;

/**
 * Boost recognition, from member updates and leaves. Returns effects to execute with origin 'automated', so
 * pause-automation and full-stop skip them all (posts and records); the next member update records the boost again
 * from Discord's premium_since, and posts only if it is still recent.
 *
 * Discord's premium_since in an update is the truth for that member, so the stored periods converge on it and a
 * stale event that got through is undone by the next update:
 * - premium_since T, and the open period started at T: nothing.
 * - premium_since T, and the open period started earlier: the old boost lapsed. Close it at T (the latest it can
 *   have ended), then open T.
 * - premium_since T, nothing open, and a closed period started at T: a stale end closed a boost that still runs.
 *   Reopen it, without a thank-you.
 * - premium_since T otherwise: open T. Thank the member in the boosts channel only if this opens the period and the
 *   update was received within RECENT_BOOST_MS of T (an existing booster first seen later, or a catch-up after a
 *   pause, is recorded silently).
 * - premium_since null, or the member left: close the open period at the event's receipt time.
 * premium_since only moves forward, so a T older than the open period's start is a stale event and changes nothing.
 */
export async function handleBoostEvent(event: MemberUpdated | MemberLeft, ctx: BoostContext): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  const state: MemberBoostState = event.kind === 'member.left' ? { inGuild: false } : { inGuild: true, premiumSince: event.premiumSince };
  return convergeEffects(ctx, event.guildId, event.userId, state, event.receivedAt, true);
}

/**
 * Converges one member's periods on a state read from Discord's REST API, at the check time, the same way as
 * handleBoostEvent but never thanking.
 */
export async function reconcileBoostPeriod(guildId: Snowflake, userId: Snowflake, state: MemberBoostState, ctx: BoostContext): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  return convergeEffects(ctx, guildId, userId, state, ctx.clock.now(), false);
}

/** Reads a member's boost state from Discord now; undefined when it could not be read. */
export type BoostLookup = (guildId: Snowflake, userId: Snowflake) => Promise<MemberBoostState | undefined>;

export interface BoostRecognitionDeps extends BoostContext {
  readonly lookup: BoostLookup;
  /** Executes the effects with origin 'automated'. */
  readonly run: (effects: readonly Effect[]) => Promise<void>;
}

/**
 * Gateway handlers for boost recognition. Everything runs one step at a time, in the order received, so each step
 * is planned against what the one before it stored.
 *
 * - Replays: a dispatch whose sequence is not newer than the last one processed in its Gateway session was
 *   processed already, and is dropped (kept in memory for the process's life).
 * - After a fresh Gateway session (not a resume), events missed while the bot was away are gone, so each open
 *   period is checked against Discord's REST API. Each member's result is applied as its own step in the same
 *   queue, and skipped if a Gateway event about that member was received after the lookup started: that event is
 *   newer than the lookup. A member whose state could not be read is left as it is. Never thanks anyone.
 */
export function createBoostRecognition(deps: BoostRecognitionDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (plan: () => Promise<readonly Effect[]>): Promise<void> => {
    const next = chain.then(async () => {
      const effects = await plan();
      if (effects.length > 0) await deps.run(effects);
    });
    chain = next.catch(() => undefined);
    return next;
  };

  /** The last sequence processed in each Gateway session. */
  const lastSequence = new Map<string, number>();
  /** Members with a REST lookup in flight or waiting to be applied: when it started, and whether an event overtook it. */
  const lookups = new Map<Snowflake, { readonly startedAt: number; overtaken: boolean }>();

  const onEvent = (event: MemberUpdated | MemberLeft) => {
    const lookup = lookups.get(event.userId);
    if (lookup && event.receivedAt.getTime() >= lookup.startedAt) lookup.overtaken = true;
    return enqueue(async () => {
      if (event.gateway) {
        const last = lastSequence.get(event.gateway.sessionId);
        if (last !== undefined && event.gateway.sequence <= last) return [];
        lastSequence.set(event.gateway.sessionId, event.gateway.sequence);
      }
      return handleBoostEvent(event, deps);
    });
  };

  const onSessionStarted = async (): Promise<void> => {
    if (!deps.config.modules.recognition.enabled) return;
    const guildId = deps.config.guildId;
    let open: readonly BoostPeriod[] = [];
    await enqueue(async () => {
      open = await deps.read.openBoostPeriods(guildId);
      return [];
    });
    const errors: unknown[] = [];
    const steps: Promise<void>[] = [];
    for (const { userId } of open) {
      const entry = { startedAt: deps.clock.now().getTime(), overtaken: false };
      lookups.set(userId, entry);
      let state: MemberBoostState | undefined;
      try {
        state = await deps.lookup(guildId, userId);
      } catch {
        state = undefined;
      }
      const step = enqueue(async () => {
        if (lookups.get(userId) === entry) lookups.delete(userId);
        if (!state || entry.overtaken) return [];
        return reconcileBoostPeriod(guildId, userId, state, deps);
      });
      steps.push(step.catch((error: unknown) => void errors.push(error)));
    }
    await Promise.all(steps);
    if (errors.length > 0) throw errors[0];
  };

  return {
    onMemberUpdated: (event: MemberUpdated) => onEvent(event),
    onMemberLeft: (event: MemberLeft) => onEvent(event),
    onSessionStarted,
  };
}

async function convergeEffects(
  ctx: BoostContext,
  guildId: Snowflake,
  userId: Snowflake,
  state: MemberBoostState,
  at: Date,
  thank: boolean,
): Promise<Effect[]> {
  const open = await ctx.read.openBoostPeriod(guildId, userId);
  const premiumSince = state.inGuild ? state.premiumSince : null;

  if (!premiumSince) {
    if (!open) return [];
    return [endEffect(guildId, userId, open.startedAt, at, state.inGuild ? 'Server boost ended' : 'Booster left the server')];
  }
  // The same boost, or a stale event from before the open one: nothing changes.
  if (open && open.startedAt.getTime() >= premiumSince.getTime()) return [];

  const effects: Effect[] = [];
  let after: { dependsOn?: string } = {};
  if (open) {
    // A missed end, revealed by a newer boost, is dated at that boost's start: the periods never overlap.
    const end = endEffect(guildId, userId, open.startedAt, premiumSince, 'Server boost restarted');
    effects.push(end);
    // The new period is opened (or reopened) only once the old one is closed.
    after = { dependsOn: end.idempotencyKey };
  }

  const key = periodKey(guildId, userId, premiumSince);
  const earlier = await ctx.read.boostPeriod(guildId, userId, premiumSince);
  if (earlier?.endedAt) {
    // A stale end closed this boost; Discord says it still runs. Undo that end, keyed by it, without a thank-you.
    effects.push({
      kind: 'reopenBoostPeriod',
      idempotencyKey: `${key}:reopen:${earlier.endedAt.getTime()}`,
      reason: 'Server boost still running',
      ...after,
      guildId,
      userId,
      startedAt: premiumSince,
      endedAt: earlier.endedAt,
    });
    return effects;
  }

  effects.push({
    kind: 'startBoostPeriod',
    idempotencyKey: `${key}:start`,
    reason: 'Server boost started',
    ...after,
    guildId,
    userId,
    startedAt: premiumSince,
  });
  const channelId = ctx.config.modules.recognition.boosts.channelId;
  // A boost dated after its receipt (clock skew) counts as recent.
  if (thank && channelId !== undefined && at.getTime() - premiumSince.getTime() <= RECENT_BOOST_MS) {
    const text = boostThanksText(userId);
    effects.push({
      kind: 'sendChannelMessage',
      idempotencyKey: `${key}:thanks`,
      reason: 'Thank a new server booster',
      // Only the run that opens the period may post.
      dependsOn: `${key}:start`,
      guildId,
      channelId,
      text,
      dryRunLog: { channelId: ctx.config.channels.modLog, summary: `Booster thank-you, not posted in <#${channelId}>: ${text}` },
    });
  }
  return effects;
}

/** Closes the period that started at startedAt. Keyed by its end time too, so a period reopened and closed again gets a new key. */
function endEffect(guildId: Snowflake, userId: Snowflake, startedAt: Date, endedAt: Date, reason: string): Effect {
  return {
    kind: 'endBoostPeriod',
    idempotencyKey: `${periodKey(guildId, userId, startedAt)}:end:${endedAt.getTime()}`,
    reason,
    guildId,
    userId,
    startedAt,
    endedAt,
  };
}
