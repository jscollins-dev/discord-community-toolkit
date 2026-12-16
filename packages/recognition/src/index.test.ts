import { DRY_RUN_MARKER, planEffects, readPortOf, type Effect, type ExecutionMode, type MemberLeft, type MemberUpdated } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import { describe, expect, it } from 'vitest';
import { boostThanksText, handleBoostEvent, RECENT_BOOST_MS, type RecognitionConfig } from './index.js';

const guildId = '100000000000000001';
const modLog = '100000000000000002';
const recognitionChannel = '100000000000000005';
const userId = '100000000000000200';

const config: RecognitionConfig = { channels: { modLog }, modules: { recognition: { enabled: true, boosts: { channelId: recognitionChannel } } } };
const NORMAL: ExecutionMode = { killSwitch: 'normal', dryRun: false };

const t0 = new Date('2026-12-01T12:00:00.000Z');
const minutes = (n: number) => new Date(t0.getTime() + n * 60_000);

const updated = (premiumSince: Date | null): MemberUpdated => ({
  kind: 'member.updated',
  eventId: `member.updated:${guildId}:${userId}:${premiumSince?.getTime() ?? 'none'}`,
  guildId,
  userId,
  premiumSince,
});
const left: MemberLeft = { kind: 'member.left', eventId: `member.left:${guildId}:${userId}:1`, guildId, userId };

// ---------------------------------------------------------------------------------------------------------------
// A stand-in for the executor: plans with the core planner (origin 'automated', as the app runs recognition), skips
// an effect whose dependency did not apply, writes boost periods through the memory store, and claims messages
// before "sending" them, so a replayed key never sends twice.

interface World {
  readonly store: MemoryStore;
  readonly sent: { channelId: string; text: string }[];
  now: Date;
}

const world = (now: Date = t0): World => ({ store: createMemoryStore({ now: () => now }), sent: [], now });

const handle = (w: World, event: MemberUpdated | MemberLeft, cfg: RecognitionConfig = config) =>
  handleBoostEvent(event, { config: cfg, clock: { now: () => w.now }, read: readPortOf(w.store) });

async function execute(w: World, effects: readonly Effect[], mode: ExecutionMode = NORMAL) {
  const plan = planEffects(effects, { mode, origin: 'automated' });
  const applied = new Set<string>();
  for (const effect of plan.run) {
    if (effect.dependsOn !== undefined && !applied.has(effect.dependsOn)) continue;
    let ok = false;
    if (effect.kind === 'startBoostPeriod' || effect.kind === 'endBoostPeriod') {
      const result =
        effect.kind === 'startBoostPeriod' ? await w.store.startBoostPeriod(effect.idempotencyKey, effect) : await w.store.endBoostPeriod(effect.idempotencyKey, effect);
      ok = result ? result.result === 'written' : (await w.store.recordResult(effect.idempotencyKey))?.result === 'written';
    } else if (effect.kind === 'sendChannelMessage' || effect.kind === 'sendModLog') {
      const claim = await w.store.claimEffect(effect.idempotencyKey, effect.kind);
      if (claim.claimed) {
        w.sent.push({ channelId: effect.channelId, text: effect.text });
        await w.store.completeEffect(effect.idempotencyKey, 'applied');
        ok = true;
      }
    }
    if (ok) applied.add(effect.idempotencyKey);
  }
  return plan;
}

const run = async (w: World, event: MemberUpdated | MemberLeft, mode: ExecutionMode = NORMAL) => execute(w, await handle(w, event), mode);
const periods = (w: World) => w.store.boostPeriods().map((p) => ({ startedAt: p.startedAt.toISOString(), endedAt: p.endedAt?.toISOString() ?? null }));

describe('a new boost', () => {
  it('is recorded from premium_since and thanked in the recognition channel', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
    expect(w.sent).toEqual([{ channelId: recognitionChannel, text: `Thanks for boosting the server, <@${userId}>.` }]);
    expect(boostThanksText(userId)).toBe(`Thanks for boosting the server, <@${userId}>.`);
  });

  it('is thanked up to 15 minutes after it started, and recorded silently after that', async () => {
    const edge = world(new Date(t0.getTime() + RECENT_BOOST_MS));
    await run(edge, updated(t0));
    expect(edge.sent).toHaveLength(1);

    const old = world(new Date(t0.getTime() + RECENT_BOOST_MS + 1));
    await run(old, updated(t0));
    expect(periods(old)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
    expect(old.sent).toEqual([]);
  });

  it('records an existing booster first seen months later without a post', async () => {
    const w = world(new Date('2027-03-01T00:00:00.000Z'));
    const effects = await handle(w, updated(t0));
    expect(effects.map((e) => e.kind)).toEqual(['startBoostPeriod']);
    await execute(w, effects);
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
    expect(w.sent).toEqual([]);
  });

  it('is never thanked twice: not on a replay, not on later updates, not when two deliveries race', async () => {
    const w = world(minutes(1));
    const first = await handle(w, updated(t0));
    await execute(w, first);
    // The same update again (a Gateway replay) and a later unrelated update (a role change) with the same boost.
    await execute(w, first);
    expect(await handle(w, updated(t0))).toEqual([]);
    await run(w, updated(t0));

    // Two deliveries planned before either ran: the same keys, so one post.
    const raced = world(minutes(1));
    const a = await handle(raced, updated(t0));
    const b = await handle(raced, updated(t0));
    expect(b).toEqual(a);
    await Promise.all([execute(raced, a), execute(raced, b)]);
    expect(w.sent).toHaveLength(1);
    expect(raced.sent).toHaveLength(1);
    expect(periods(raced)).toHaveLength(1);
  });
});

describe('the end of a boost', () => {
  it('closes the open period when premium_since goes null', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(60);
    await run(w, updated(null));
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: minutes(60).toISOString() }]);
    expect(w.sent).toHaveLength(1);
  });

  it('closes the open period when the member leaves', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(90);
    const effects = await handle(w, left);
    expect(effects).toEqual([expect.objectContaining({ kind: 'endBoostPeriod', reason: 'Booster left the server' })]);
    await execute(w, effects);
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: minutes(90).toISOString() }]);
  });

  it('does nothing for a member who is not boosting and has nothing open', async () => {
    const w = world();
    expect(await handle(w, updated(null))).toEqual([]);
    expect(await handle(w, left)).toEqual([]);
  });
});

describe('a lapsed boost that restarts', () => {
  it('closes the old period and opens the new one, thanking only a recent restart', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    // The update that ended the first boost was missed; the next one already shows a new boost.
    const restart = minutes(500);
    w.now = minutes(505);
    const effects = await handle(w, updated(restart));
    expect(effects.map((e) => e.kind)).toEqual(['endBoostPeriod', 'startBoostPeriod', 'sendChannelMessage']);
    await execute(w, effects);
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: minutes(505).toISOString() },
      { startedAt: restart.toISOString(), endedAt: null },
    ]);
    expect(w.sent).toHaveLength(2);

    // A restart seen long after it began is recorded the same way, silently.
    const later = minutes(5_000);
    w.now = minutes(9_000);
    await run(w, updated(later));
    expect(periods(w).at(-1)).toEqual({ startedAt: later.toISOString(), endedAt: null });
    expect(w.sent).toHaveLength(2);
  });

  it('opens and thanks a boost again after an earlier one ended', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(100);
    await run(w, updated(null));
    w.now = minutes(201);
    await run(w, updated(minutes(200)));
    expect(periods(w)).toHaveLength(2);
    expect(w.sent).toHaveLength(2);
  });
});

describe('kill switch and dry-run', () => {
  it('pause-automation and full-stop skip both the post and the record; the next update records without a late post', async () => {
    for (const killSwitch of ['pause-automation', 'full-stop'] as const) {
      const w = world(minutes(1));
      const plan = await run(w, updated(t0), { killSwitch, dryRun: false });
      expect(plan.run).toEqual([]);
      expect(plan.skipped.map((s) => s.effect.kind)).toEqual(['startBoostPeriod', 'sendChannelMessage']);
      expect(periods(w)).toEqual([]);

      // Resumed after the 15 minutes: the next member update self-heals the record, with no thank-you.
      w.now = minutes(30);
      await run(w, updated(t0));
      expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
      expect(w.sent).toEqual([]);
    }
  });

  it('dry-run records the boost and shows the thank-you as a marked mod-log line, posting nothing in the recognition channel', async () => {
    const w = world(minutes(1));
    const plan = await run(w, updated(t0), { killSwitch: 'normal', dryRun: true });
    expect(plan.run.map((e) => e.kind)).toEqual(['startBoostPeriod', 'sendModLog']);
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
    expect(w.sent).toEqual([
      { channelId: modLog, text: `${DRY_RUN_MARKER} Booster thank-you, not posted in <#${recognitionChannel}>: Thanks for boosting the server, <@${userId}>.` },
    ]);
  });
});

describe('when off', () => {
  it('does nothing while recognition is disabled', async () => {
    const w = world(minutes(1));
    const off: RecognitionConfig = { ...config, modules: { recognition: { enabled: false, boosts: {} } } };
    expect(await handle(w, updated(t0), off)).toEqual([]);
  });
});
