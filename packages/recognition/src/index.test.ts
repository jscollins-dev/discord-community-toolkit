import { DRY_RUN_MARKER, planEffects, readPortOf, type Effect, type ExecutionMode, type MemberLeft, type MemberUpdated } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import { describe, expect, it } from 'vitest';
import { boostThanksText, createBoostRecognition, handleBoostEvent, reconcileBoostPeriod, RECENT_BOOST_MS, type BoostLookup, type RecognitionConfig } from './index.js';

const guildId = '100000000000000001';
const modLog = '100000000000000002';
const recognitionChannel = '100000000000000005';
const userId = '100000000000000200';

const config: RecognitionConfig = { guildId, channels: { modLog }, modules: { recognition: { enabled: true, boosts: { channelId: recognitionChannel } } } };
const NORMAL: ExecutionMode = { killSwitch: 'normal', dryRun: false };

const t0 = new Date('2026-12-01T12:00:00.000Z');
const minutes = (n: number) => new Date(t0.getTime() + n * 60_000);

type Unreceived<E> = Omit<E, 'receivedAt'> & { readonly receivedAt?: Date };
type BoostEvent = Unreceived<MemberUpdated> | Unreceived<MemberLeft>;

const updated = (premiumSince: Date | null, receivedAt?: Date): Unreceived<MemberUpdated> => ({
  kind: 'member.updated',
  eventId: `member.updated:${guildId}:${userId}:${premiumSince?.getTime() ?? 'none'}`,
  guildId,
  userId,
  premiumSince,
  ...(receivedAt ? { receivedAt } : {}),
});
const leftAt = (receivedAt?: Date): Unreceived<MemberLeft> => ({
  kind: 'member.left',
  eventId: `member.left:${guildId}:${userId}:${receivedAt?.getTime() ?? 1}`,
  guildId,
  userId,
  ...(receivedAt ? { receivedAt } : {}),
});
const left = leftAt();

// ---------------------------------------------------------------------------------------------------------------
// A stand-in for the executor: plans with the core planner (origin 'automated', as the app runs recognition), skips
// an effect whose dependency did not apply, writes boost periods through the memory store, and claims messages
// before "sending" them, so a replayed key never sends twice. As in the real executor, a replayed end or reopen
// satisfies its dependents and a replayed start does not, so only the run that opens a period may thank.

interface World {
  readonly store: MemoryStore;
  readonly sent: { channelId: string; text: string }[];
  now: Date;
}

const world = (now: Date = t0): World => ({ store: createMemoryStore({ now: () => now }), sent: [], now });

const ctx = (w: World, cfg: RecognitionConfig = config) => ({ config: cfg, clock: { now: () => w.now }, read: readPortOf(w.store) });
/** Handles the event as received at w.now, unless it carries its own receipt time (a replay of a delivered event). */
const handle = (w: World, event: BoostEvent, cfg: RecognitionConfig = config) =>
  handleBoostEvent({ ...event, receivedAt: event.receivedAt ?? w.now } as MemberUpdated | MemberLeft, ctx(w, cfg));

async function execute(w: World, effects: readonly Effect[], mode: ExecutionMode = NORMAL) {
  const plan = planEffects(effects, { mode, origin: 'automated' });
  const applied = new Set<string>();
  for (const effect of plan.run) {
    if (effect.dependsOn !== undefined && !applied.has(effect.dependsOn)) continue;
    let ok = false;
    if (effect.kind === 'startBoostPeriod' || effect.kind === 'endBoostPeriod' || effect.kind === 'reopenBoostPeriod') {
      const result =
        effect.kind === 'startBoostPeriod'
          ? await w.store.startBoostPeriod(effect.idempotencyKey, effect)
          : effect.kind === 'endBoostPeriod'
            ? await w.store.endBoostPeriod(effect.idempotencyKey, effect)
            : await w.store.reopenBoostPeriod(effect.idempotencyKey, effect);
      ok = result
        ? result.result === 'written'
        : effect.kind !== 'startBoostPeriod' && (await w.store.recordResult(effect.idempotencyKey))?.result === 'written';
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

const run = async (w: World, event: BoostEvent, mode: ExecutionMode = NORMAL) => execute(w, await handle(w, event), mode);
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
    // The old boost ended at the latest when the new one started: no overlap.
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: restart.toISOString() },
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

describe('converging on Discord\'s state', () => {
  it('a stale end that closed the current boost is undone by its next update: reopened, not thanked again', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(60);
    await run(w, updated(null));
    const b = minutes(200);
    w.now = minutes(201);
    await run(w, updated(b));
    expect(w.sent).toHaveLength(2);

    // A's end and A's leave arrive again (a replay the guard did not catch): each closes B, as the truth of its moment.
    for (const [i, stale] of [updated(null), left].entries()) {
      w.now = minutes(300 + i);
      await run(w, stale);
      expect(periods(w).at(-1)).toEqual({ startedAt: b.toISOString(), endedAt: minutes(300 + i).toISOString() });

      // B's next update (a role change, say) still says B: the period is reopened, keyed by the end it undoes.
      w.now = minutes(310 + i);
      const effects = await handle(w, updated(b));
      expect(effects).toEqual([
        expect.objectContaining({ kind: 'reopenBoostPeriod', idempotencyKey: `recognition:boost:${guildId}:${userId}:${b.getTime()}:reopen:${minutes(300 + i).getTime()}` }),
      ]);
      await execute(w, effects);
      expect(periods(w)).toEqual([
        { startedAt: t0.toISOString(), endedAt: minutes(60).toISOString() },
        { startedAt: b.toISOString(), endedAt: null },
      ]);
    }
    expect(w.sent).toHaveLength(2);

    // B's real end later closes it again.
    w.now = minutes(400);
    await run(w, updated(null));
    expect(periods(w).at(-1)).toEqual({ startedAt: b.toISOString(), endedAt: minutes(400).toISOString() });
  });

  it('a replayed start of an earlier boost changes nothing', async () => {
    const w = world(minutes(201));
    await run(w, updated(minutes(200)));
    expect(await handle(w, updated(t0))).toEqual([]);
  });

  it('cannot open an earlier boost after a later one was recorded, and reopens the later one if a stale end had closed it', async () => {
    const w = world(minutes(1));
    // B (started at 200) was opened and closed by a stale end. A boost start only moves forward, so an earlier A
    // (from a stale event) is refused and records nothing.
    await w.store.startBoostPeriod('b', { guildId, userId, startedAt: minutes(200) });
    await w.store.endBoostPeriod('b-end', { guildId, userId, startedAt: minutes(200), endedAt: minutes(250) });
    expect(await w.store.startBoostPeriod('a', { guildId, userId, startedAt: t0 })).toEqual({ result: 'unchanged' });
    w.now = minutes(260);
    const effects = await handle(w, updated(minutes(200)));
    expect(effects.map((e) => e.kind)).toEqual(['reopenBoostPeriod']);
    await execute(w, effects);
    expect(periods(w)).toEqual([{ startedAt: minutes(200).toISOString(), endedAt: null }]);
    expect(w.sent).toEqual([]);
  });

  it('does not reopen an earlier boost once a later one was recorded', async () => {
    const w = world(minutes(1));
    await w.store.startBoostPeriod('a', { guildId, userId, startedAt: t0 });
    await w.store.endBoostPeriod('a-end', { guildId, userId, startedAt: t0, endedAt: minutes(100) });
    await w.store.startBoostPeriod('b', { guildId, userId, startedAt: minutes(200) });
    await w.store.endBoostPeriod('b-end', { guildId, userId, startedAt: minutes(200), endedAt: minutes(250) });
    expect(await w.store.reopenBoostPeriod('a-reopen', { guildId, userId, startedAt: t0, endedAt: minutes(100) })).toEqual({ result: 'unchanged' });
    // The refusal does not block the later boost.
    expect(await w.store.reopenBoostPeriod('b-reopen', { guildId, userId, startedAt: minutes(200), endedAt: minutes(250) })).toEqual({ result: 'written' });
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: minutes(100).toISOString() },
      { startedAt: minutes(200).toISOString(), endedAt: null },
    ]);
  });
});

describe('receipt time, not queue time', () => {
  it('thanks a boost received within 15 minutes even when its turn in the queue comes later', async () => {
    const w = world(minutes(60));
    // Received at 14:59 after the boost began, handled at 60 minutes.
    await run(w, updated(t0, new Date(t0.getTime() + RECENT_BOOST_MS - 1_000)));
    expect(w.sent).toHaveLength(1);
  });

  it('ends a period at the time the end was received', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(120);
    await run(w, updated(null, minutes(90)));
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: minutes(90).toISOString() }]);

    const leaving = world(minutes(1));
    await run(leaving, updated(t0));
    leaving.now = minutes(120);
    await run(leaving, leftAt(minutes(95)));
    expect(periods(leaving)).toEqual([{ startedAt: t0.toISOString(), endedAt: minutes(95).toISOString() }]);
  });
});

describe('reconciling open periods after a fresh Gateway session', () => {
  const others = { gone: '100000000000000201', stopped: '100000000000000202', restarted: '100000000000000203', unread: '100000000000000204' };

  async function seeded() {
    const w = world(minutes(1));
    for (const id of [userId, ...Object.values(others)]) {
      await w.store.startBoostPeriod(`seed:${id}`, { guildId, userId: id, startedAt: t0 });
    }
    w.now = minutes(1_000);
    const restartedAt = minutes(995);
    const lookup: BoostLookup = async (_guild, id) => {
      if (id === others.gone) return { inGuild: false };
      if (id === others.stopped) return { inGuild: true, premiumSince: null };
      if (id === others.restarted) return { inGuild: true, premiumSince: restartedAt };
      if (id === others.unread) return undefined;
      return { inGuild: true, premiumSince: t0 };
    };
    return { w, lookup, restartedAt };
  }
  const byUser = (w: World) =>
    Object.fromEntries(
      w.store
        .boostPeriods()
        .map((p) => [`${p.userId}:${p.startedAt.toISOString()}`, p.endedAt?.toISOString() ?? null] as const),
    );
  const reconcile = (w: World, lookup: BoostLookup, mode: ExecutionMode = NORMAL, cfg: RecognitionConfig = config) => {
    const batches: Effect[][] = [];
    const recognition = createBoostRecognition({
      ...ctx(w, cfg),
      lookup,
      run: async (effects) => {
        batches.push([...effects]);
        await execute(w, effects, mode);
      },
    });
    return { recognition, batches };
  };

  it('closes departed and lapsed boosters at the check time, and a restarted boost at its new start, opening nothing', async () => {
    const { w, lookup, restartedAt } = await seeded();
    const { recognition, batches } = reconcile(w, lookup);
    await recognition.onSessionStarted();
    expect(batches.flat().map((e) => e.kind)).not.toContain('sendChannelMessage');
    expect(byUser(w)).toEqual({
      [`${userId}:${t0.toISOString()}`]: null,
      [`${others.gone}:${t0.toISOString()}`]: minutes(1_000).toISOString(),
      [`${others.stopped}:${t0.toISOString()}`]: minutes(1_000).toISOString(),
      // The new boost is left to the member's next update, which records it (and thanks them if it is recent).
      [`${others.restarted}:${t0.toISOString()}`]: restartedAt.toISOString(),
      [`${others.unread}:${t0.toISOString()}`]: null,
    });
    expect(w.sent).toEqual([]);
  });

  it('only closes: never opens, reopens or thanks, even for a boost that started moments ago', async () => {
    const { w } = await seeded();
    const { recognition, batches } = reconcile(w, async () => ({ inGuild: true, premiumSince: minutes(999) }));
    await recognition.onSessionStarted();
    expect(batches).toEqual(Array(5).fill([expect.objectContaining({ kind: 'endBoostPeriod', endedAt: minutes(999) })]));
    expect(w.store.boostPeriods().filter((p) => p.endedAt === null)).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it('changes nothing unless the period looked up is still the open one', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    const [a] = w.store.boostPeriods();
    w.now = minutes(100);
    await run(w, updated(minutes(90)));
    expect(await reconcileBoostPeriod(a!, { inGuild: false }, ctx(w))).toEqual([]);
    expect(await reconcileBoostPeriod({ ...a!, startedAt: minutes(90) }, { inGuild: true, premiumSince: minutes(90) }, ctx(w))).toEqual([]);
    expect(await reconcileBoostPeriod({ ...a!, startedAt: minutes(90) }, { inGuild: true, premiumSince: t0 }, ctx(w))).toEqual([]);
  });

  it('is skipped by pause-automation and full-stop, and keeps its records live in dry-run', async () => {
    for (const killSwitch of ['pause-automation', 'full-stop'] as const) {
      const { w, lookup } = await seeded();
      await reconcile(w, lookup, { killSwitch, dryRun: false }).recognition.onSessionStarted();
      expect(w.store.boostPeriods().filter((p) => p.endedAt !== null)).toEqual([]);
    }
    const { w, lookup } = await seeded();
    await reconcile(w, lookup, { killSwitch: 'normal', dryRun: true }).recognition.onSessionStarted();
    expect(w.store.boostPeriods().filter((p) => p.endedAt !== null)).toHaveLength(3);
    expect(w.sent).toEqual([]);
  });

  it('does nothing while recognition is disabled', async () => {
    const { w, lookup } = await seeded();
    const off: RecognitionConfig = { ...config, modules: { recognition: { enabled: false, boosts: {} } } };
    const { recognition, batches } = reconcile(w, lookup, NORMAL, off);
    await recognition.onSessionStarted();
    expect(batches).toEqual([]);
    expect(await reconcileBoostPeriod({ guildId, userId, startedAt: t0, endedAt: null }, { inGuild: false }, ctx(w, off))).toEqual([]);
  });
});

describe('reconciliation and live events in one queue', () => {
  /** A boost A open since t0; the REST lookup for it is held until released, with the given answer. */
  async function racing(answer: Awaited<ReturnType<BoostLookup>>) {
    const w = world(minutes(1));
    await w.store.startBoostPeriod('seed', { guildId, userId, startedAt: t0 });
    w.now = minutes(100);
    let release: (() => void) | undefined;
    const lookup: BoostLookup = () => new Promise((resolve) => (release = () => resolve(answer)));
    const recognition = createBoostRecognition({ ...ctx(w), lookup, run: async (effects) => void (await execute(w, effects)) });
    const reconciled = recognition.onSessionStarted();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
    return { w, recognition, reconciled, release };
  }

  it('a REST "not boosting" read before a new boost B arrived does not end anything at the check time', async () => {
    const { w, recognition, reconciled, release } = await racing({ inGuild: true, premiumSince: null });
    // B starts while the lookup is out; its update is received after the lookup started.
    const b = minutes(99);
    const boosted = recognition.onMemberUpdated({ ...updated(b), receivedAt: minutes(100) } as MemberUpdated);
    release();
    await Promise.all([reconciled, boosted]);
    // A closed at B's start by the live update; B open and thanked. The older REST result is skipped: no overlap.
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: b.toISOString() },
      { startedAt: b.toISOString(), endedAt: null },
    ]);
    expect(w.sent).toHaveLength(1);
  });

  it('a REST read that already shows B does not swallow the live thank-you for B', async () => {
    const b = minutes(99);
    const { w, recognition, reconciled, release } = await racing({ inGuild: true, premiumSince: b });
    const boosted = recognition.onMemberUpdated({ ...updated(b), receivedAt: minutes(100) } as MemberUpdated);
    release();
    await Promise.all([reconciled, boosted]);
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: b.toISOString() },
      { startedAt: b.toISOString(), endedAt: null },
    ]);
    expect(w.sent).toEqual([{ channelId: recognitionChannel, text: boostThanksText(userId) }]);
  });

  it('drops the result of a check a newer fresh session replaced, and of a check overtaken by a live update', async () => {
    const w = world(minutes(1));
    await w.store.startBoostPeriod('seed', { guildId, userId, startedAt: t0 });
    w.now = minutes(100);
    const releases: (() => void)[] = [];
    const lookup: BoostLookup = () => new Promise((resolve) => releases.push(() => resolve({ inGuild: true, premiumSince: null })));
    const recognition = createBoostRecognition({ ...ctx(w), lookup, run: async (effects) => void (await execute(w, effects)) });
    const first = recognition.onSessionStarted();
    while (releases.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const second = recognition.onSessionStarted();
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
    // B starts and is thanked live while both lookups are out; then both answer "not boosting" (read before B).
    const b = minutes(99);
    await recognition.onMemberUpdated({ ...updated(b), receivedAt: minutes(100) } as MemberUpdated);
    releases[0]!();
    releases[1]!();
    await Promise.all([first, second]);
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: b.toISOString() },
      { startedAt: b.toISOString(), endedAt: null },
    ]);
    expect(w.sent).toHaveLength(1);
  });

  it('drops the result of a replaced check even when no event arrived', async () => {
    const w = world(minutes(1));
    await w.store.startBoostPeriod('seed', { guildId, userId, startedAt: t0 });
    w.now = minutes(100);
    const answers = [{ inGuild: false } as const, { inGuild: true, premiumSince: t0 }];
    const releases: (() => void)[] = [];
    const lookup: BoostLookup = () => new Promise((resolve) => { const answer = answers[releases.length]; releases.push(() => resolve(answer)); });
    const recognition = createBoostRecognition({ ...ctx(w), lookup, run: async (effects) => void (await execute(w, effects)) });
    const first = recognition.onSessionStarted();
    while (releases.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const second = recognition.onSessionStarted();
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
    releases[0]!();
    releases[1]!();
    await Promise.all([first, second]);
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: null }]);
  });

  it('applies a REST result when no event about the member arrived after its lookup started', async () => {
    const { w, recognition, reconciled, release } = await racing({ inGuild: true, premiumSince: null });
    // An event about someone else does not hold it back.
    const other = recognition.onMemberUpdated({ ...updated(null), userId: '100000000000000999', receivedAt: minutes(100) } as MemberUpdated);
    release();
    await Promise.all([reconciled, other]);
    expect(periods(w)).toEqual([{ startedAt: t0.toISOString(), endedAt: minutes(100).toISOString() }]);
  });
});

describe('an end observed after the next boost began', () => {
  it('is capped at the next boost\'s start when that boost opens: from a REST "not boosting" read', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    const [a] = w.store.boostPeriods();
    // The reconnect check reads "not boosting" at 100; B started at 95, and its update arrives at 101.
    w.now = minutes(100);
    await execute(w, await reconcileBoostPeriod(a!, { inGuild: true, premiumSince: null }, ctx(w)));
    w.now = minutes(101);
    await run(w, updated(minutes(95)));
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: minutes(95).toISOString() },
      { startedAt: minutes(95).toISOString(), endedAt: null },
    ]);
  });

  it('is capped at the next boost\'s start when that boost opens: from a Gateway end received late', async () => {
    const w = world(minutes(1));
    await run(w, updated(t0));
    w.now = minutes(101);
    await run(w, updated(null, minutes(100)));
    await run(w, updated(minutes(95)));
    expect(periods(w)).toEqual([
      { startedAt: t0.toISOString(), endedAt: minutes(95).toISOString() },
      { startedAt: minutes(95).toISOString(), endedAt: null },
    ]);
  });

  it('cannot arise from an older boost recorded after the next one: that open is refused', async () => {
    const w = world(minutes(1));
    // B (from 300) closed by a stale end at 400. An older A cannot be recorded after it, so nothing overlaps B.
    await w.store.startBoostPeriod('b', { guildId, userId, startedAt: minutes(300) });
    await w.store.endBoostPeriod('b-end', { guildId, userId, startedAt: minutes(300), endedAt: minutes(400) });
    expect(await w.store.startBoostPeriod('a', { guildId, userId, startedAt: t0 })).toEqual({ result: 'unchanged' });
    expect(await w.store.endBoostPeriod('a-end', { guildId, userId, startedAt: t0, endedAt: minutes(500) })).toEqual({ result: 'unchanged' });
    expect(await w.store.reopenBoostPeriod('b-reopen', { guildId, userId, startedAt: minutes(300), endedAt: minutes(400) })).toEqual({ result: 'written' });
    expect(periods(w)).toEqual([{ startedAt: minutes(300).toISOString(), endedAt: null }]);
  });
});

describe('Gateway replays', () => {
  const at = (sequence: number, sessionId = 'session-a') => ({ gateway: { sessionId, sequence } });

  it('drops a dispatch not newer than the last one processed in its session, and keeps sessions apart', async () => {
    const w = world(minutes(1));
    const recognition = createBoostRecognition({ ...ctx(w), lookup: async () => undefined, run: async (effects) => void (await execute(w, effects)) });
    const b = minutes(200);
    await recognition.onMemberUpdated({ ...updated(t0), receivedAt: minutes(1), ...at(10) } as MemberUpdated);
    await recognition.onMemberUpdated({ ...updated(null), receivedAt: minutes(60), ...at(11) } as MemberUpdated);
    await recognition.onMemberUpdated({ ...updated(b), receivedAt: minutes(201), ...at(12) } as MemberUpdated);
    // Replays of A's end and leave, with their original sequence numbers.
    await recognition.onMemberUpdated({ ...updated(null), receivedAt: minutes(300), ...at(11) } as MemberUpdated);
    await recognition.onMemberLeft({ ...left, receivedAt: minutes(300), ...at(12) } as MemberLeft);
    expect(periods(w).at(-1)).toEqual({ startedAt: b.toISOString(), endedAt: null });
    // A new session numbers from 1 again.
    await recognition.onMemberUpdated({ ...updated(null), receivedAt: minutes(400), ...at(1, 'session-b') } as MemberUpdated);
    expect(periods(w).at(-1)).toEqual({ startedAt: b.toISOString(), endedAt: minutes(400).toISOString() });
  });
});
