import { Permission, type DiscordPort, type Effect, type Store } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import { exampleConfig } from '@dctk/config/examples';
import { EventEmitter } from 'node:events';
import { Events, GatewayDispatchEvents, GatewayIntentBits, PermissionFlagsBits, RESTJSONErrorCodes, type Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { createExecutor } from './executor.js';
import { intentsFor } from './gateway.js';
import { attachGatewayEvents, fetchMemberBoostState, toMemberLeft, toMemberUpdated } from './gateway-events.js';
import { startReadyz } from './readyz.js';

describe('core permission bits', () => {
  it('match discord.js', () => {
    for (const [name, bit] of Object.entries(Permission)) {
      expect(bit, name).toBe(PermissionFlagsBits[name as keyof typeof PermissionFlagsBits]);
    }
  });
});

describe('intentsFor', () => {
  it('does not request Message Content unless the config opts in', () => {
    expect(intentsFor(exampleConfig)).not.toContain(GatewayIntentBits.MessageContent);
    const optedIn = { ...exampleConfig, modules: { ...exampleConfig.modules, automod: { ...exampleConfig.modules.automod, enabled: true, messageContent: true } } };
    expect(intentsFor(optedIn)).toContain(GatewayIntentBits.MessageContent);
  });

  it('asks for Server Members when recognition is on, and never for Message Content because of it', () => {
    const base = { ...exampleConfig, modules: { ...exampleConfig.modules, automod: { ...exampleConfig.modules.automod, enabled: false } } };
    expect(intentsFor(base)).not.toContain(GatewayIntentBits.GuildMembers);
    const on = { ...base, modules: { ...base.modules, recognition: { enabled: true, boosts: { channelId: '100000000000000005' } } } };
    expect(intentsFor(on)).toContain(GatewayIntentBits.GuildMembers);
    expect(intentsFor(on)).not.toContain(GatewayIntentBits.MessageContent);
  });
});

describe('member update and leave events', () => {
  const g = '100000000000000001';
  const u = '100000000000000200';

  it('reads the boost state from a raw member update', () => {
    expect(toMemberUpdated({ guild_id: g, user: { id: u }, premium_since: '2026-12-01T12:00:00.000+00:00' }, new Date(7))).toEqual({
      kind: 'member.updated',
      eventId: `member.updated:${g}:${u}:${Date.parse('2026-12-01T12:00:00.000Z')}`,
      guildId: g,
      userId: u,
      premiumSince: new Date('2026-12-01T12:00:00.000Z'),
      receivedAt: new Date(7),
    });
    expect(toMemberUpdated({ guild_id: g, user: { id: u }, premium_since: null })?.premiumSince).toBeNull();
  });

  it('skips an update that does not say whether the member boosts', () => {
    expect(toMemberUpdated({ guild_id: g, user: { id: u } })).toBeUndefined();
    expect(toMemberUpdated({ guild_id: g, user: { id: u }, premium_since: 'not a date' })).toBeUndefined();
  });

  it('builds member.left from a raw member remove', () => {
    expect(toMemberLeft({ guild_id: g, user: { id: u } }, new Date(5))).toEqual({
      kind: 'member.left',
      eventId: `member.left:${g}:${u}:5`,
      guildId: g,
      userId: u,
      receivedAt: new Date(5),
    });
  });

  it('stamps receipt time and the Gateway position when the dispatch arrives, and reports a fresh session on READY but not on RESUMED', async () => {
    const client = new EventEmitter() as unknown as Client;
    const seen: string[] = [];
    const before = Date.now();
    const position = (e: { gateway?: { sessionId: string; sequence: number } }) => (e.gateway ? `${e.gateway.sessionId}#${e.gateway.sequence}` : 'none');
    const detach = attachGatewayEvents(client, exampleConfig, {
      onMemberUpdated: (e) => void seen.push(`update ${e.receivedAt.getTime() >= before} ${position(e)}`),
      onMemberLeft: (e) => void seen.push(`left ${e.receivedAt.getTime() >= before} ${position(e)}`),
      onSessionStarted: () => void seen.push('session'),
    });
    const guild = exampleConfig.guildId;
    const raw = (t: string, s: number | null, d: unknown) => client.emit(Events.Raw, { op: 0, t, s, d }, 0);
    // Before READY the session is not known, so no position is attached.
    raw(GatewayDispatchEvents.GuildMemberUpdate, 1, { guild_id: guild, user: { id: u }, premium_since: null });
    raw(GatewayDispatchEvents.Ready, 2, { session_id: 'session-a' });
    raw(GatewayDispatchEvents.GuildMemberUpdate, 3, { guild_id: guild, user: { id: u }, premium_since: null });
    raw(GatewayDispatchEvents.GuildMemberUpdate, 4, { guild_id: '999', user: { id: u }, premium_since: null });
    raw(GatewayDispatchEvents.GuildMemberRemove, 5, { guild_id: guild, user: { id: u } });
    raw(GatewayDispatchEvents.Resumed, 6, {});
    raw(GatewayDispatchEvents.GuildMemberRemove, 7, { guild_id: guild, user: { id: u } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual(['update true none', 'session', 'update true session-a#3', 'left true session-a#5', 'left true session-a#7']);
    detach();
    expect(client.listenerCount(Events.Raw)).toBe(0);
  });

  it('reads a member boost state over REST: in the guild, gone, or unknown', async () => {
    const reply = (fn: () => unknown) => ({ rest: { get: async () => fn() } }) as unknown as Client;
    const member = (fields: object) => () => ({ user: { id: u }, roles: [], joined_at: '2026-01-01T00:00:00.000Z', deaf: false, mute: false, flags: 0, ...fields });
    expect(await fetchMemberBoostState(reply(member({ premium_since: '2026-12-01T12:00:00.000Z' })), g, u)).toEqual({
      inGuild: true,
      premiumSince: new Date('2026-12-01T12:00:00.000Z'),
    });
    expect(await fetchMemberBoostState(reply(member({ premium_since: null })), g, u)).toEqual({ inGuild: true, premiumSince: null });
    // Discord leaves premium_since out of a member who is not boosting.
    expect(await fetchMemberBoostState(reply(member({})), g, u)).toEqual({ inGuild: true, premiumSince: null });
    const fail = (code: number) => () => {
      throw Object.assign(new Error('rest'), { code });
    };
    expect(await fetchMemberBoostState(reply(fail(RESTJSONErrorCodes.UnknownMember)), g, u)).toEqual({ inGuild: false });
    // A failed request, a reply that is not a member, or an unreadable timestamp changes nothing.
    expect(await fetchMemberBoostState(reply(fail(50013)), g, u)).toBeUndefined();
    expect(await fetchMemberBoostState(reply(() => ({})), g, u)).toBeUndefined();
    expect(await fetchMemberBoostState(reply(() => null), g, u)).toBeUndefined();
    expect(await fetchMemberBoostState(reply(member({ premium_since: 'not a date' })), g, u)).toBeUndefined();
    expect(await fetchMemberBoostState(reply(member({ premium_since: 12 })), g, u)).toBeUndefined();
  });
});

/** These tests post no report cards. */
const noCards = { channelId: '100000000000000003', render: () => ({ content: '' }) };

describe('executor', () => {
  const g = '100000000000000001';
  const modLog = '100000000000000002';
  const target = '100000000000000200';
  const calls: string[] = [];
  const discord = (overrides: Partial<DiscordPort> = {}): DiscordPort => ({
    deleteMessage: async () => void calls.push('delete'),
    timeoutMember: async () => void calls.push('timeout'),
    kickMember: async () => void calls.push('kick'),
    banMember: async () => void calls.push('ban'),
    untimeoutMember: async () => void calls.push('untimeout'),
    unbanMember: async () => void calls.push('unban'),
    setSlowmode: async () => void calls.push('slowmode'),
    setChannelLock: async () => {
      calls.push('lock');
      return { SendMessages: 'inherit', SendMessagesInThreads: 'inherit', CreatePublicThreads: 'inherit', CreatePrivateThreads: 'inherit' };
    },
    sendDirectMessage: async () => void calls.push('dm'),
    sendMessage: async ({ content }) => {
      calls.push(`send:${content}`);
      return { messageId: '1' };
    },
    editMessage: async () => void calls.push('edit'),
    ...overrides,
  });
  const normal = async () => ({ killSwitch: 'normal' as const, dryRun: false });
  const timeout: Effect = { kind: 'timeoutMember', idempotencyKey: 'evt-1:timeout', reason: 'spam', guildId: g, userId: target, durationMs: 1000 };
  const ban: Effect = { kind: 'banMember', idempotencyKey: 'evt-2:ban', reason: 'raid', guildId: g, userId: target, deleteMessageSeconds: 0 };
  const banCase: Effect = {
    kind: 'recordCase',
    idempotencyKey: 'evt-2:case',
    reason: 'raid',
    dependsOn: 'evt-2:ban',
    case: { guildId: g, type: 'ban', targetUserId: target, actorId: '100000000000000300', ruleId: null, channelId: null, messageLink: null, expiresAt: null, metadata: {} },
    modLog: { channelId: modLog, summary: 'Ban <@200>: raid' },
  };

  it('applies an effect once, even if the same event is replayed', async () => {
    calls.length = 0;
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store: createMemoryStore(), mode: normal });
    await executor.execute([timeout], 'automated');
    const replay = await executor.execute([timeout], 'automated');
    expect(calls).toEqual(['timeout']);
    expect(replay.outcomes[0]?.status).toBe('duplicate');
  });

  it('applies an effect once when two deliveries of it run at the same time', async () => {
    calls.length = 0;
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store: createMemoryStore(), mode: normal });
    await Promise.all([executor.execute([timeout, banCase], 'manual'), executor.execute([timeout, banCase], 'manual')]);
    expect(calls).toEqual(['timeout']);
  });

  it('records no case for a ban that failed', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    const failing = discord({ banMember: async () => Promise.reject(new Error('missing permissions')) });
    const result = await createExecutor({ reportQueue: noCards, discord: failing, store, mode: normal }).execute([ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['banMember', 'failed'],
      ['recordCase', 'skipped'],
    ]);
    expect(store.cases()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('numbers the case and posts it once the action succeeded', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    const result = await createExecutor({ reportQueue: noCards, discord: discord(), store, mode: normal }).execute([ban, banCase], 'manual');
    expect(result.outcomes[1]).toMatchObject({ status: 'applied', detail: { caseNumber: 1 } });
    expect(calls).toEqual(['ban', 'send:Case #1 · Ban <@200>: raid']);
    expect(store.cases()[0]?.reason).toBe('raid');
  });

  it('keeps the case when recording the ban\'s completion fails', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    const flaky: Store = { ...store, completeEffect: async () => Promise.reject(new Error('database blip')) };
    const result = await createExecutor({ reportQueue: noCards, discord: discord(), store: flaky, mode: normal, completionRetryDelaysMs: [0, 0] }).execute([ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['banMember', 'applied'],
      ['recordCase', 'applied'],
    ]);
    expect(store.cases()).toHaveLength(1);
  });

  it('retries recording a known success, so a later replay still sees it', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    let failures = 2;
    const flaky: Store = {
      ...store,
      completeEffect: async (key, outcome) => (failures-- > 0 ? Promise.reject(new Error('database blip')) : store.completeEffect(key, outcome)),
    };
    await createExecutor({ reportQueue: noCards, discord: discord(), store: flaky, mode: normal, completionRetryDelaysMs: [0, 0] }).execute([ban], 'manual');
    expect(store.claims().get('evt-2:ban')?.outcome).toBe('applied');
    expect(await store.listUnfinishedClaims(new Date(Date.now() + 1000))).toEqual([]);
  });

  it('leaves an unrecordable success claimed for reconciliation, and never bans again', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    let outage = true;
    const flaky: Store = {
      ...store,
      completeEffect: async (key, outcome) => (outage ? Promise.reject(new Error('outage')) : store.completeEffect(key, outcome)),
      createCase: async (key, input) => (outage ? Promise.reject(new Error('outage')) : store.createCase(key, input)),
    };
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store: flaky, mode: normal, completionRetryDelaysMs: [0, 0] });
    const first = await executor.execute([ban, banCase], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'failed']);
    outage = false;
    const replay = await executor.execute([ban, banCase], 'manual');
    expect(replay.outcomes.map((o) => [o.status, o.alreadyApplied])).toEqual([
      ['duplicate', false],
      ['skipped', undefined],
    ]);
    expect(calls).toEqual(['ban']);
    const unfinished = await store.listUnfinishedClaims(new Date(Date.now() + 1000));
    expect(unfinished.map((c) => [c.key, c.kind])).toEqual([['evt-2:ban', 'banMember']]);
  });

  it('records a lost case on replay without banning again', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    let failCase = true;
    const flaky: Store = {
      ...store,
      createCase: async (key, input) => (failCase ? Promise.reject(new Error('database blip')) : store.createCase(key, input)),
    };
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store: flaky, mode: normal });
    const first = await executor.execute([ban, banCase], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'failed']);
    failCase = false;
    const replay = await executor.execute([ban, banCase], 'manual');
    expect(replay.outcomes.map((o) => [o.status, o.alreadyApplied])).toEqual([
      ['duplicate', true],
      ['applied', undefined],
    ]);
    expect(calls).toEqual(['ban', 'send:Case #1 · Ban <@200>: raid']);
  });

  it('lets only one of two racing kill-switch changes land, and records no case for the loser', async () => {
    calls.length = 0;
    const store = createMemoryStore();
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store, mode: normal });
    const change = (key: string, state: 'full-stop' | 'pause-automation'): Effect[] => [
      { kind: 'setKillSwitch', idempotencyKey: `${key}:set`, reason: 'incident', guildId: g, from: 'normal', state, configured: 'normal', actorId: '100000000000000300' },
      {
        kind: 'recordCase',
        idempotencyKey: `${key}:case`,
        reason: 'incident',
        dependsOn: `${key}:set`,
        case: { guildId: g, type: 'killswitch', targetUserId: null, actorId: '100000000000000300', ruleId: null, channelId: null, messageLink: null, expiresAt: null, metadata: {} },
        modLog: { channelId: modLog, summary: `Kill switch: ${state}` },
      },
    ];
    const [a, b] = await Promise.all([executor.execute(change('k1', 'full-stop'), 'manual'), executor.execute(change('k2', 'pause-automation'), 'manual')]);
    expect(a.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(b.outcomes.map((o) => o.status)).toEqual(['refused', 'skipped']);
    expect(await store.getKillSwitch(g)).toBe('full-stop');
    expect(store.cases()).toHaveLength(1);
  });

  it('applies nothing from automation while paused', async () => {
    calls.length = 0;
    const executor = createExecutor({ reportQueue: noCards, discord: discord(), store: createMemoryStore(), mode: async () => ({ killSwitch: 'pause-automation', dryRun: false }) });
    await executor.execute([timeout], 'automated');
    expect(calls).toEqual([]);
  });
});

describe('/readyz', () => {
  it('answers 200 only when every check passes', async () => {
    let gatewayReady = false;
    const server = await startReadyz({ port: 0, checks: { gateway: () => gatewayReady, database: async () => true } });
    try {
      const url = `http://127.0.0.1:${server.port}/readyz`;
      expect((await fetch(url)).status).toBe(503);
      gatewayReady = true;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
