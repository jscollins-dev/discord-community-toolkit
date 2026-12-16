// Booster recognition end to end, as the app wires it: raw Gateway dispatches into attachGatewayEvents, through
// createBoostRecognition's queue, into the real executor and the memory store.
import type { ToolkitConfig } from '@dctk/config';
import { exampleConfig } from '@dctk/config/examples';
import { readPortOf, type DiscordPort, type MemberLeft, type MemberUpdated } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import { attachGatewayEvents, createExecutor } from '@dctk/discord-node';
import { createBoostRecognition } from '@dctk/recognition';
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

function app(opts: { guard: boolean }) {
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
    lookup: async () => undefined,
    run: async (effects) => void (await executor.execute(effects, 'automated')),
  });
  const pass = opts.guard ? <E,>(e: E) => e : unguarded;
  attachGatewayEvents(client, config, {
    onMemberUpdated: (e) => void pending.push(recognition.onMemberUpdated(pass(e))),
    onMemberLeft: (e) => void pending.push(recognition.onMemberLeft(pass(e))),
  });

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

  raw(GatewayDispatchEvents.Ready, { session_id: 'session-1' });
  return { store, posts, update, remove, settle, open };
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
});
