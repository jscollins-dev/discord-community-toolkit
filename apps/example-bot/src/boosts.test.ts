// Booster recognition end to end, as the app wires it: raw Gateway dispatches into attachGatewayEvents, through
// createBoostRecognition's queue, into the real executor and the memory store.
import type { ToolkitConfig } from '@dctk/config';
import { exampleConfig } from '@dctk/config/examples';
import { readPortOf, type DiscordPort, type MemberLeft, type MemberUpdated } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import { attachGatewayEvents, createExecutor } from '@dctk/discord-node';
import { createBoostRecognition, type BoostLookup } from '@dctk/recognition';
import { Events, GatewayDispatchEvents, type Client } from 'discord.js';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

const recognitionChannel = '100000000000000005';
const config: ToolkitConfig = {
  ...exampleConfig,
  modules: { ...exampleConfig.modules, recognition: { enabled: true, boosts: { channelId: recognitionChannel } } },
};
const guild = config.guildId;
const user = '100000000000000200';

// Recent, by the real clock the listener stamps receipt with, so both boosts are thanked when they start.
const A = new Date(Date.now() - 10 * 60_000);
const B = new Date(Date.now() - 60_000);

/** Strips the Gateway position from events, as if the replay guard were not there. */
type Strip = <E extends MemberUpdated | MemberLeft>(event: E) => E;
const unguarded: Strip = (event) => {
  const { gateway: _ignored, ...rest } = event;
  return rest as typeof event;
};

function app(opts: { guard: boolean; lookup?: BoostLookup }) {
  const client = new EventEmitter() as unknown as Client;
  const store = createMemoryStore();
  const posts: string[] = [];
  const discord = new Proxy({} as DiscordPort, {
    get: (_target, method) => async (input: { channelId?: string; content?: string }) => {
      if (method === 'sendMessage') posts.push(`${input.channelId}: ${input.content}`);
      return { messageId: '100000000000000900' };
    },
  });
  const executor = createExecutor({
    discord,
    store,
    mode: async () => ({ killSwitch: 'normal', dryRun: false }),
    reportQueue: { channelId: config.channels.reports, render: () => ({ content: '' }) },
  });
  let pending: Promise<void>[] = [];
  const recognition = createBoostRecognition({
    config,
    clock: { now: () => new Date() },
    read: readPortOf(store),
    lookup: (guildId, userId) => (opts.lookup ?? (async () => undefined))(guildId, userId),
    run: async (effects) => void (await executor.execute(effects, 'automated')),
  });
  const pass = opts.guard ? <E,>(e: E) => e : unguarded;
  attachGatewayEvents(client, config, {
    onMemberUpdated: (e) => void pending.push(recognition.onMemberUpdated(pass(e))),
    onMemberLeft: (e) => void pending.push(recognition.onMemberLeft(pass(e))),
    onSessionStarted: () => void checks.push(recognition.onSessionStarted()),
  });
  const checks: Promise<void>[] = [];

  let sequence = 0;
  const raw = (t: string, d: unknown, s = ++sequence) => {
    client.emit(Events.Raw, { op: 0, t, s, d }, 0);
    return s;
  };
  const settle = async () => {
    // The listener hands events on in a microtask; then wait for every queued step.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const now = pending;
    pending = [];
    await Promise.all(now);
  };
  const update = (premiumSince: Date | null, s?: number) =>
    raw(GatewayDispatchEvents.GuildMemberUpdate, { guild_id: guild, user: { id: user }, premium_since: premiumSince?.toISOString() ?? null }, s);
  const remove = (s?: number) => raw(GatewayDispatchEvents.GuildMemberRemove, { guild_id: guild, user: { id: user } }, s);
  const open = () => store.boostPeriods().filter((p) => p.endedAt === null).map((p) => p.startedAt.toISOString());

  const ready = (sessionId: string) => raw(GatewayDispatchEvents.Ready, { session_id: sessionId });
  const periods = () => store.boostPeriods().map((p) => [p.startedAt.toISOString(), p.endedAt?.toISOString() ?? null]);

  ready('session-1');
  return { store, posts, update, remove, settle, open, ready, periods, checks };
}

describe('booster recognition through the Gateway listener', () => {
  it('start A, end A, start B, then a replay of A\'s end or of a removal: B stays open', async () => {
    const w = app({ guard: true });
    w.update(A);
    await w.settle();
    const endA = w.update(null);
    await w.settle();
    const removeSeq = w.remove();
    await w.settle();
    w.update(B);
    await w.settle();
    expect(w.open()).toEqual([B.toISOString()]);
    expect(w.posts).toHaveLength(2);

    // A resume replays A's end and the removal with their original sequence numbers.
    w.update(null, endA);
    w.remove(removeSeq);
    await w.settle();
    expect(w.open()).toEqual([B.toISOString()]);
  });

  it('without the replay guard, a replayed end or removal closes B, and B\'s next update reopens it with no second thank-you', async () => {
    for (const replay of ['end', 'remove'] as const) {
      const w = app({ guard: false });
      w.update(A);
      await w.settle();
      const endA = w.update(null);
      await w.settle();
      const removeSeq = w.remove();
      await w.settle();
      w.update(B);
      await w.settle();
      const thanked = w.posts.length;
      expect(thanked).toBe(2);

      if (replay === 'end') w.update(null, endA);
      else w.remove(removeSeq);
      await w.settle();
      expect(w.open()).toEqual([]);

      // Convergence: B's next update (a role change, say) still carries B's premium_since.
      w.update(B);
      await w.settle();
      expect(w.open()).toEqual([B.toISOString()]);
      expect(w.store.boostPeriods().filter((p) => p.startedAt.getTime() === B.getTime())).toHaveLength(1);
      expect(w.posts).toHaveLength(thanked);
    }
  });

  it('a reconnect check replaced by a newer READY does not close the boost a live update opened meanwhile', async () => {
    // Codex round 3, finding 1: READY 1 and READY 2 each look A up; B opens live; both lookups then answer "not boosting".
    const answers: (() => void)[] = [];
    const lookup: BoostLookup = () => new Promise((resolve) => answers.push(() => resolve({ inGuild: true, premiumSince: null })));
    const w = app({ guard: true, lookup });
    w.update(A);
    await w.settle();
    w.ready('session-2');
    while (answers.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
    w.ready('session-3');
    while (answers.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
    w.update(B);
    await w.settle();
    answers[0]!();
    answers[1]!();
    await Promise.all(w.checks);
    await w.settle();
    expect(w.periods()).toEqual([
      [A.toISOString(), B.toISOString()],
      [B.toISOString(), null],
    ]);
    expect(w.posts).toHaveLength(2);
  });

  it('a reconnect check that reads B before B\'s update arrives closes A only, and the live update opens and thanks B', async () => {
    // Codex round 3, finding 2: REST already shows B; B's dispatch comes after the check is applied.
    let restSaysB = false;
    const w = app({ guard: true, lookup: async () => (restSaysB ? { inGuild: true, premiumSince: B } : undefined) });
    w.update(A);
    await w.settle();
    restSaysB = true;
    w.ready('session-2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(w.checks);
    expect(w.periods()).toEqual([[A.toISOString(), B.toISOString()]]);
    expect(w.posts).toHaveLength(1);

    w.update(B);
    await w.settle();
    expect(w.periods()).toEqual([
      [A.toISOString(), B.toISOString()],
      [B.toISOString(), null],
    ]);
    expect(w.posts).toHaveLength(2);
  });

  it('a delayed update still showing A, after the reconnect check closed A for B, does not reopen A or block B', async () => {
    // Codex round 4: REST shows B and closes A at B's start; a Gateway update from before B (premium_since A) arrives,
    // then B's update. A was superseded, so it stays closed, and B opens and is thanked.
    let restSaysB = false;
    const w = app({ guard: true, lookup: async () => (restSaysB ? { inGuild: true, premiumSince: B } : undefined) });
    w.update(A);
    await w.settle();
    restSaysB = true;
    w.ready('session-2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(w.checks);
    expect(w.periods()).toEqual([[A.toISOString(), B.toISOString()]]);

    w.update(A);
    await w.settle();
    expect(w.periods()).toEqual([[A.toISOString(), B.toISOString()]]);

    w.update(B);
    await w.settle();
    expect(w.periods()).toEqual([
      [A.toISOString(), B.toISOString()],
      [B.toISOString(), null],
    ]);
    expect(w.posts).toEqual([
      `${recognitionChannel}: Thanks for boosting the server, <@${user}>.`,
      `${recognitionChannel}: Thanks for boosting the server, <@${user}>.`,
    ]);

    // B's later updates change nothing and post nothing more.
    w.update(B);
    await w.settle();
    expect(w.open()).toEqual([B.toISOString()]);
    expect(w.posts).toHaveLength(2);
  });

  it('an update for an unseen boost that started before A, after the check closed A for B, records and posts nothing', async () => {
    // Codex round 5: as round 4, then an update for a boost Z that started before A, then B's update. A member's boost
    // start only moves forward, so Z is refused (no record, no thank-you), and B opens and is thanked once.
    const Z = new Date(A.getTime() - 2 * 60_000); // still recent, so a wrongly opened Z would be thanked
    let restSaysB = false;
    const w = app({ guard: true, lookup: async () => (restSaysB ? { inGuild: true, premiumSince: B } : undefined) });
    w.update(A);
    await w.settle();
    restSaysB = true;
    w.ready('session-2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(w.checks);
    expect(w.periods()).toEqual([[A.toISOString(), B.toISOString()]]);

    w.update(A);
    await w.settle();
    w.update(Z);
    await w.settle();
    expect(w.periods()).toEqual([[A.toISOString(), B.toISOString()]]);
    expect(w.posts).toHaveLength(1);

    w.update(B);
    await w.settle();
    expect(w.periods()).toEqual([
      [A.toISOString(), B.toISOString()],
      [B.toISOString(), null],
    ]);
    expect(w.posts).toEqual([
      `${recognitionChannel}: Thanks for boosting the server, <@${user}>.`,
      `${recognitionChannel}: Thanks for boosting the server, <@${user}>.`,
    ]);

    w.update(B);
    await w.settle();
    expect(w.open()).toEqual([B.toISOString()]);
    expect(w.posts).toHaveLength(2);
  });

  it('an end observed late is capped at the next boost\'s start, from a REST read or from a Gateway end', async () => {
    // Codex round 3, finding 3: A is closed at observation time, after B began; B's update arrives later.
    const restEnd = app({ guard: true, lookup: async () => ({ inGuild: true, premiumSince: null }) });
    restEnd.update(A);
    await restEnd.settle();
    restEnd.ready('session-2');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(restEnd.checks);
    restEnd.update(B);
    await restEnd.settle();

    const gatewayEnd = app({ guard: true });
    gatewayEnd.update(A);
    await gatewayEnd.settle();
    gatewayEnd.update(null);
    await gatewayEnd.settle();
    gatewayEnd.update(B);
    await gatewayEnd.settle();

    for (const w of [restEnd, gatewayEnd]) {
      expect(w.periods()).toEqual([
        [A.toISOString(), B.toISOString()],
        [B.toISOString(), null],
      ]);
      expect(w.posts).toHaveLength(2);
    }
  });
});
