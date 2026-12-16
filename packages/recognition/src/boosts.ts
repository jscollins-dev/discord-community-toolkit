import type { BoostPeriod, Effect, EventContext, MemberBoostState, MemberLeft, MemberUpdated, ReadPort, Snowflake } from '@dctk/core';
import type { RecognitionConfig } from './config.js';

/** A boost is thanked only if it was received this soon after it started; an older one (seen late) is recorded without a post. */
export const RECENT_BOOST_MS = 15 * 60_000;

export const boostThanksText = (userId: Snowflake): string => `Thanks for boosting the server, <@${userId}>.`;

/** What the boost handlers need: config, clock (the reconnect check's time), and the boost period reads. */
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
 *   Reopen it, without a thank-you. The store refuses if the reconnect check marked it superseded (REST showed a
 *   later boost, so this update is from before it).
 * - premium_since T otherwise: open T. Thank the member in the boosts channel only if this opens the period and the
 *   update was received within RECENT_BOOST_MS of T (an existing booster first seen later, or a catch-up after a
 *   pause, is recorded silently).
 * - premium_since null, or the member left: close the open period at the event's receipt time.
 * Opening or reopening T also caps, in the same store transaction, any earlier period that ended after T (an end
 * observed late) to end at T, so periods never overlap.
 * premium_since only moves forward, so a T older than the open period's start is a stale event and changes nothing.
 * The store holds to the same rule across all of a member's periods: it refuses to open or reopen T when any period of
 * that member, open or closed, started after T. A refused open records nothing and posts no thank-you.
 */
export async function handleBoostEvent(event: MemberUpdated | MemberLeft, ctx: BoostContext): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  const state: MemberBoostState = event.kind === 'member.left' ? { inGuild: false } : { inGuild: true, premiumSince: event.premiumSince };
  return convergeEffects(ctx, event.guildId, event.userId, state, event.receivedAt);
}

/**
 * The reconnect check for one open period: closes it if Discord's REST API says the member left or stopped boosting
 * (at the check time), or boosts since a later start (at that start, marked superseded: the boost it was looked up for
 * lapsed, and is never reopened). It never
 * opens, reopens or thanks: a boost begun while the bot was away is recorded, and thanked if recent, by the member's
 * next update. Nothing happens unless `period` is still the member's open period, so a result read before a live
 * event changed the member's periods cannot undo that event.
 */
export async function reconcileBoostPeriod(period: BoostPeriod, state: MemberBoostState, ctx: BoostContext): Promise<readonly Effect[]> {
  if (!ctx.config.modules.recognition.enabled) return [];
  const { guildId, userId, startedAt } = period;
  const open = await ctx.read.openBoostPeriod(guildId, userId);
  if (!open || open.startedAt.getTime() !== startedAt.getTime()) return [];
  if (!state.inGuild) return [endEffect(guildId, userId, startedAt, ctx.clock.now(), 'Booster left the server')];
  if (!state.premiumSince) return [endEffect(guildId, userId, startedAt, ctx.clock.now(), 'Server boost ended')];
  // A later boost: the one looked up lapsed by then. The same or an older start changes nothing.
  // Marked superseded, so a Gateway update delayed from before the later boost cannot reopen it.
  if (state.premiumSince.getTime() > startedAt.getTime()) {
    return [endEffect(guildId, userId, startedAt, state.premiumSince, 'Server boost restarted', true)];
  }
  return [];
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
 * - After a fresh Gateway session (not a resume), ends missed while the bot was away are gone, so each open period
 *   is checked against Discord's REST API and closed if the member left or stopped boosting (reconcileBoostPeriod).
 *   The check only closes periods. Each result is applied as its own step in the same queue, and dropped if a newer
 *   fresh session started a newer check, if a Gateway event about that member was received since this check began
 *   (the event carries the member's state too, and is newer), or if the member's open period is no longer the one
 *   looked up. A member whose state could not be read is left as it is.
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
  /** Counts the Gateway events received; for each member, the count when the last event about them was received. */
  let received = 0;
  const lastReceived = new Map<Snowflake, number>();
  /** The current reconnect check: each fresh session starts a new one and retires the one before. */
  let generation = 0;

  const onEvent = (event: MemberUpdated | MemberLeft) => {
    lastReceived.set(event.userId, ++received);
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
    const check = ++generation;
    const since = received;
    const current = (userId: Snowflake) => check === generation && (lastReceived.get(userId) ?? 0) <= since;
    const guildId = deps.config.guildId;
    let open: readonly BoostPeriod[] = [];
    await enqueue(async () => {
      open = await deps.read.openBoostPeriods(guildId);
      return [];
    });
    const errors: unknown[] = [];
    const steps: Promise<void>[] = [];
    for (const period of open) {
      if (check !== generation) break;
      if (!current(period.userId)) continue;
      let state: MemberBoostState | undefined;
      try {
        state = await deps.lookup(guildId, period.userId);
      } catch {
        state = undefined;
      }
      const step = enqueue(async () => {
        if (!state || !current(period.userId)) return [];
        return reconcileBoostPeriod(period, state, deps);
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
  if (channelId !== undefined && at.getTime() - premiumSince.getTime() <= RECENT_BOOST_MS) {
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
function endEffect(guildId: Snowflake, userId: Snowflake, startedAt: Date, endedAt: Date, reason: string, superseded = false): Effect {
  return {
    ...(superseded ? { superseded: true } : {}),
    kind: 'endBoostPeriod',
    idempotencyKey: `${periodKey(guildId, userId, startedAt)}:end:${endedAt.getTime()}`,
    reason,
    guildId,
    userId,
    startedAt,
    endedAt,
  };
}
