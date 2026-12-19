/**
 * Channel locks end to end: the executor and the real discord.js adapter against a stand-in for Discord's REST API.
 * Who can post is worked out by discord.js from the roles and overwrites (channel.permissionsFor), not asserted
 * from the calls made.
 */
import { CHANNEL_LOCK_PERMISSIONS, type CaseFields, type Effect, type ExecutionMode, type Store } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import { Client, GatewayIntentBits, OverwriteType, PermissionFlagsBits as P, RESTJSONErrorCodes, Routes, type GuildChannel } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { createDiscordJsPort } from './discord-port.js';
import { createExecutor } from './executor.js';
import { LOCK_INCOMPLETE_REPLY, replyFor, UNLOCK_INCOMPLETE_REPLY } from './interactions.js';

const G = '100000000000000001';
const MOD_LOG = '100000000000000002';
const CHANNEL = '500000000000000001';
const OWNER = '300000000000000001';
/** Roles. */
const MEMBER = '200000000000000001';
const MODERATOR = '200000000000000002';
const TESTER = '200000000000000003';
const BOT_ROLE = '200000000000000004';
const HELPER = '200000000000000005';
const NEWCOMER = '200000000000000006';
/** Members. */
const BOT = '300000000000000010';
const ALICE = '300000000000000011';
const MOD = '300000000000000012';
const QA = '300000000000000013';
const GUEST = '300000000000000014';
const LEFT = '300000000000000015';
const CATEGORY = '500000000000000002';
const THREAD = '500000000000000003';

const POSTING = P.SendMessages | P.SendMessagesInThreads | P.CreatePublicThreads | P.CreatePrivateThreads;

interface Overwrite {
  id: string;
  type: OverwriteType;
  allow: bigint;
  deny: bigint;
}
const role = (id: string, allow = 0n, deny = 0n): Overwrite => ({ id, type: OverwriteType.Role, allow, deny });
const user = (id: string, allow = 0n, deny = 0n): Overwrite => ({ id, type: OverwriteType.Member, allow, deny });

/** A guild with one channel, held as raw API data. Every request reads or writes it. */
function fakeGuild(overwrites: readonly Overwrite[]) {
  const roles = new Map<string, bigint>([
    [G, P.ViewChannel | POSTING],
    [MEMBER, 0n],
    [MODERATOR, 0n],
    [TESTER, 0n],
    [BOT_ROLE, P.ManageRoles | P.ManageChannels | P.ViewChannel | POSTING],
    [HELPER, 0n],
  ]);
  const members = new Map<string, string[]>([
    [BOT, [BOT_ROLE]],
    [ALICE, [MEMBER]],
    [MOD, [MEMBER, MODERATOR]],
    [QA, [MEMBER, TESTER]],
    [GUEST, []],
  ]);
  const state = new Map(overwrites.map((o) => [o.id, { ...o }]));
  /** Overwrite IDs whose writes fail. */
  const failing = new Set<string>();
  const writes: string[] = [];
  /** The channel's category, when it has one. */
  const category: { overwrites?: readonly Overwrite[] } = {};
  /** Runs after each channel read. */
  const hooks: { afterChannelRead?: () => void } = {};
  const apiOverwrites = (list: Iterable<Overwrite>) => [...list].map((o) => ({ id: o.id, type: o.type, allow: String(o.allow), deny: String(o.deny) }));
  const apiError = (code: number) => Object.assign(new Error(`api error ${code}`), { code });
  const apiRole = (id: string) => ({
    id,
    name: id,
    permissions: String(roles.get(id)),
    position: id === G ? 0 : 1,
    color: 0,
    hoist: false,
    managed: id === BOT_ROLE,
    mentionable: false,
    flags: 0,
    ...(id === BOT_ROLE ? { tags: { bot_id: BOT } } : {}),
  });
  const apiMember = (id: string) => ({ user: { id, username: id }, roles: members.get(id), joined_at: '2026-01-01T00:00:00.000Z', deaf: false, mute: false, flags: 0 });
  const apiChannel = () => ({
    id: CHANNEL,
    guild_id: G,
    type: 0,
    name: 'general',
    position: 0,
    parent_id: category.overwrites ? CATEGORY : null,
    permission_overwrites: apiOverwrites(state.values()),
  });

  /** A new client over the same guild, as after a restart. */
  const connect = () => {
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    client.user = { id: BOT } as Client<true>['user'];
    const rest = client.rest as unknown as Record<'get' | 'put' | 'delete', (route: string, options?: { body?: unknown }) => Promise<unknown>>;
    rest.get = async (route) => {
      if (route === Routes.guild(G)) return { id: G, name: 'Test', owner_id: OWNER, roles: [...roles.keys()].map(apiRole), emojis: [], stickers: [], features: [] };
      if (route === Routes.channel(CHANNEL)) {
        const read = apiChannel();
        hooks.afterChannelRead?.();
        return read;
      }
      if (route === Routes.channel(CATEGORY)) {
        return { id: CATEGORY, guild_id: G, type: 4, name: 'area', position: 0, permission_overwrites: apiOverwrites(category.overwrites ?? []) };
      }
      if (route === Routes.channel(THREAD)) {
        return { id: THREAD, guild_id: G, type: 11, name: 'post', parent_id: CHANNEL, thread_metadata: { archived: false, auto_archive_duration: 60, archive_timestamp: '2026-01-01T00:00:00.000Z', locked: false } };
      }
      const id = route.split('/').at(-1) as string;
      if (route === Routes.guildMember(G, id)) {
        if (!members.has(id)) throw apiError(RESTJSONErrorCodes.UnknownMember);
        return apiMember(id);
      }
      throw new Error(`unexpected GET ${route}`);
    };
    const target = (route: string) => {
      const id = route.split('/').at(-1) as string;
      expect(route).toBe(Routes.channelPermission(CHANNEL, id));
      if (failing.has(id)) throw apiError(RESTJSONErrorCodes.MissingPermissions);
      return id;
    };
    rest.put = async (route, options) => {
      const id = target(route);
      const body = options?.body as { type: OverwriteType; allow: bigint; deny: bigint };
      writes.push(id);
      state.set(id, { id, type: body.type, allow: BigInt(body.allow), deny: BigInt(body.deny) });
    };
    rest.delete = async (route) => {
      const id = target(route);
      writes.push(id);
      state.delete(id);
    };
    return client;
  };

  /** The lock permissions this member has in the channel now, as discord.js computes them. */
  const can = async (memberId: string): Promise<string[]> => {
    const guild = await connect().guilds.fetch(G);
    const channel = (await guild.channels.fetch(CHANNEL)) as GuildChannel;
    const permissions = channel.permissionsFor(await guild.members.fetch(memberId));
    return CHANNEL_LOCK_PERMISSIONS.filter((p) => permissions.has(P[p]));
  };

  const snapshot = () => [...state.values()].map((o) => ({ ...o })).sort((a, b) => a.id.localeCompare(b.id));
  return { connect, can, snapshot, state, roles, members, failing, writes, category, hooks };
}

/** The channel as found live: the Member role's overwrite allows posting, plus unrelated bits to leave alone. */
const START: readonly Overwrite[] = [
  role(G, 0n, P.MentionEveryone),
  role(MEMBER, P.ViewChannel | P.SendMessages | P.SendMessagesInThreads, P.AttachFiles),
  role(HELPER, P.CreatePublicThreads, P.CreatePrivateThreads),
  role(TESTER, P.ViewChannel, P.CreatePrivateThreads),
  role(BOT_ROLE, P.ViewChannel | P.SendMessages),
  user(GUEST, P.SendMessages | P.ViewChannel),
  user(ALICE, P.AddReactions),
  user(LEFT, P.SendMessages),
  user(MOD, P.EmbedLinks, P.CreatePrivateThreads),
];

const EXEMPT = [MODERATOR, TESTER];
const caseOf = (type: 'lock' | 'unlock'): CaseFields => ({
  guildId: G,
  type,
  targetUserId: null,
  actorId: MOD,
  ruleId: null,
  channelId: CHANNEL,
  messageLink: null,
  expiresAt: null,
  metadata: {},
});

let next = 0;
/** A /lock or /unlock as the moderation handler plans it: the channel action, then its case. */
function command(type: 'lock' | 'unlock', channelId = CHANNEL): Effect[] {
  const key = `interaction-${next++}:${type}`;
  return [
    { kind: 'setChannelLock', idempotencyKey: key, reason: 'raid', guildId: G, channelId, locked: type === 'lock', exemptRoleIds: EXEMPT },
    { kind: 'recordCase', idempotencyKey: `${key}:case`, reason: 'raid', dependsOn: key, case: { ...caseOf(type), channelId }, modLog: { channelId: MOD_LOG, summary: type } },
  ];
}

/** A process: its own client and executor, over a guild and a store that outlive it. */
function bot(guild: ReturnType<typeof fakeGuild>, store: Store, mode: () => Promise<ExecutionMode> = async () => ({ killSwitch: 'normal', dryRun: false })) {
  const discord = createDiscordJsPort(guild.connect());
  const modLog: string[] = [];
  const executor = createExecutor({
    discord: {
      ...discord,
      sendMessage: async ({ content }) => {
        modLog.push(content);
        return { messageId: '700000000000000001' };
      },
    },
    store,
    mode,
    reportQueue: { channelId: MOD_LOG, render: () => ({ content: '' }) },
  });
  const execute = (type: 'lock' | 'unlock', channelId?: string) => executor.execute(command(type, channelId), 'manual');
  const run = async (type: 'lock' | 'unlock') => (await execute(type)).outcomes[0]!;
  return { lock: () => run('lock'), unlock: () => run('unlock'), execute, modLog };
}

function setup(start: readonly Overwrite[] = START, store: MemoryStore = createMemoryStore()) {
  const guild = fakeGuild(start);
  return { guild, store, ...bot(guild, store) };
}

const ALL = [...CHANNEL_LOCK_PERMISSIONS];
const NON_STAFF = [ALICE, GUEST];

async function expectLocked(guild: ReturnType<typeof fakeGuild>) {
  for (const id of NON_STAFF) expect(await guild.can(id), id).toEqual([]);
  // MOD's own overwrite denies private threads, before and during the lock.
  expect(await guild.can(MOD)).toEqual(ALL.filter((p) => p !== 'CreatePrivateThreads'));
  // The Tester overwrite denies private threads, and a lock does not flip that.
  expect(await guild.can(QA)).toEqual(ALL.filter((p) => p !== 'CreatePrivateThreads'));
  expect(await guild.can(BOT)).toEqual(ALL);
}

describe('channel lock', () => {
  it('starts with members able to post despite nothing on @everyone', async () => {
    const { guild } = setup();
    expect(await guild.can(ALICE)).toContain('SendMessages');
    expect(await guild.can(GUEST)).toContain('SendMessages');
  });

  it('stops everyone below staff, keeps staff and the bot, and leaves other permissions alone', async () => {
    const { guild, lock } = setup();
    expect((await lock()).status).toBe('applied');
    await expectLocked(guild);
    const member = guild.state.get(MEMBER)!;
    expect(member.allow).toBe(P.ViewChannel);
    expect(member.deny).toBe(P.AttachFiles | POSTING);
    // A non-exempt overwrite that allows nothing is not touched; staff members' own overwrites never are.
    expect(guild.state.get(ALICE)).toEqual(user(ALICE, P.AddReactions));
    expect(guild.state.get(MOD)).toEqual(user(MOD, P.EmbedLinks, P.CreatePrivateThreads));
    expect(guild.state.get(BOT_ROLE)).toEqual(role(BOT_ROLE, P.ViewChannel | P.SendMessages));
    // The bot's and the staff's allows are in place before any deny.
    expect(guild.writes.slice(0, 3)).toEqual([BOT, MODERATOR, TESTER]);
  });

  it('unlock puts every overwrite back exactly and removes the ones the lock created', async () => {
    const { guild, store, lock, unlock } = setup();
    const before = guild.snapshot();
    await lock();
    expect((await unlock()).status).toBe('applied');
    expect(guild.snapshot()).toEqual(before);
    expect(await guild.can(ALICE)).toContain('SendMessages');
    expect(await store.getChannelLock(G, CHANNEL)).toBeUndefined();
    expect((await unlock()).detail).toEqual({ result: 'not-locked' });
  });

  it('works on a channel with no overwrites at all', async () => {
    const { guild, lock, unlock } = setup([]);
    await lock();
    expect(await guild.can(ALICE)).toEqual([]);
    expect(await guild.can(MOD)).toEqual(ALL);
    await unlock();
    expect(guild.snapshot()).toEqual([]);
  });

  it('refuses an unlock with nothing to undo', async () => {
    const { guild, unlock } = setup();
    expect((await unlock()).detail).toEqual({ result: 'not-locked' });
    expect(guild.writes).toEqual([]);
  });

  it('a repeated lock catches an allow added since, and keeps the first prior state', async () => {
    const { guild, lock, unlock } = setup();
    const before = guild.snapshot();
    await lock();
    // By hand, while locked: a new role granted an overwrite, and Member allowed again.
    guild.roles.set(NEWCOMER, 0n);
    guild.members.get(GUEST)!.push(NEWCOMER);
    guild.state.set(NEWCOMER, role(NEWCOMER, P.SendMessages));
    guild.state.get(MEMBER)!.deny &= ~P.SendMessages;
    guild.state.get(MEMBER)!.allow |= P.SendMessages;
    expect(await guild.can(ALICE)).toContain('SendMessages');
    await lock();
    await lock();
    await expectLocked(guild);
    await unlock();
    expect(guild.snapshot()).toEqual([...before, role(NEWCOMER, P.SendMessages)].sort((a, b) => a.id.localeCompare(b.id)));
  });

  it('unlocks after a restart, even when the lock case never saved', async () => {
    const guild = fakeGuild(START);
    const store = createMemoryStore();
    const before = guild.snapshot();
    await bot(guild, {
      ...store,
      createCase: async () => {
        throw new Error('connection reset');
      },
    }).lock();
    expect(store.cases()).toEqual([]);
    expect((await bot(guild, store).unlock()).status).toBe('applied');
    expect(guild.snapshot()).toEqual(before);
  });

  it('a lock that fails on one overwrite denies the rest, and can be retried or undone', async () => {
    for (const recover of ['retry', 'unlock'] as const) {
      const { guild, lock, unlock } = setup();
      const before = guild.snapshot();
      guild.failing.add(MEMBER);
      expect((await lock()).status).toBe('failed');
      expect(await guild.can(GUEST)).toEqual([]);
      guild.failing.clear();
      if (recover === 'retry') {
        await lock();
        await expectLocked(guild);
      }
      expect((await unlock()).status).toBe('applied');
      expect(guild.snapshot()).toEqual(before);
    }
  });

  it('denies nothing when the bot or a staff role cannot be allowed first', async () => {
    const { guild, lock, unlock } = setup();
    const before = guild.snapshot();
    guild.failing.add(BOT);
    expect((await lock()).status).toBe('failed');
    expect(guild.writes).toEqual([MODERATOR, TESTER]);
    expect(await guild.can(ALICE)).toContain('SendMessages');
    guild.failing.clear();
    await unlock();
    expect(guild.snapshot()).toEqual(before);
  });

  it('a partly failed unlock keeps the bot allowed and the record, and a second unlock finishes', async () => {
    const { guild, store, lock, unlock } = setup();
    const before = guild.snapshot();
    await lock();
    guild.failing.add(MEMBER);
    expect((await unlock()).status).toBe('failed');
    expect(await guild.can(BOT)).toEqual(ALL);
    expect(await guild.can(MOD)).toContain('SendMessages');
    expect(await store.getChannelLock(G, CHANNEL)).toBeDefined();
    guild.failing.clear();
    expect((await unlock()).status).toBe('applied');
    expect(guild.snapshot()).toEqual(before);
  });

  it('skips overwrites and roles removed while locked', async () => {
    const { guild, lock, unlock } = setup();
    await lock();
    guild.state.delete(GUEST); // overwrite removed by hand
    guild.roles.delete(HELPER); // role deleted, which takes its overwrite with it
    guild.state.delete(HELPER);
    guild.state.get(MEMBER)!.allow |= P.EmbedLinks; // unrelated hand edit
    expect((await unlock()).status).toBe('applied');
    expect(guild.state.has(GUEST)).toBe(false);
    expect(guild.state.has(HELPER)).toBe(false);
    expect(guild.state.get(MEMBER)).toEqual(role(MEMBER, P.ViewChannel | P.SendMessages | P.SendMessagesInThreads | P.EmbedLinks, P.AttachFiles));
  });

  it('unlocks a lock taken by v0.2.5, which only its case describes, also after locking again', async () => {
    // v0.2.5 denied @everyone and recorded what @everyone held on the lock case. Nothing else was stored.
    const locked = [role(G, 0n, POSTING), ...START.slice(1)];
    for (const relock of [false, true]) {
      const { guild, store, lock, unlock } = setup(locked);
      await store.createCase('v025', {
        ...caseOf('lock'),
        reason: 'raid',
        metadata: {
          'lockReplaced.SendMessages': 'allow',
          'lockReplaced.SendMessagesInThreads': 'inherit',
          'lockReplaced.CreatePublicThreads': 'deny',
          'lockReplaced.CreatePrivateThreads': 'inherit',
        },
      });
      if (relock) {
        await lock();
        await expectLocked(guild);
      }
      expect((await unlock()).status).toBe('applied');
      const everyone = role(G, P.SendMessages, P.CreatePublicThreads);
      expect(guild.snapshot()).toEqual([everyone, ...START.slice(1)].sort((a, b) => a.id.localeCompare(b.id)));
      expect((await unlock()).detail).toEqual({ result: 'not-locked' });
    }
  });

  it('does not treat its own lock case as an open lock once the unlock is done', async () => {
    const guild = fakeGuild(START);
    const store = createMemoryStore();
    await bot(guild, store).lock();
    // The unlock's case is lost, so the lock case stays the latest one.
    await bot(guild, {
      ...store,
      createCase: async () => {
        throw new Error('connection reset');
      },
    }).unlock();
    expect((await bot(guild, store).unlock()).detail).toEqual({ result: 'not-locked' });
  });

  it('keeps no record of a lock the kill switch stopped before it wrote anything', async () => {
    const guild = fakeGuild(START);
    const store = createMemoryStore();
    let reads = 0;
    // Normal for the batch and the early check, full-stop by the time the channel has been read.
    const stopped = bot(guild, store, async () => ({ killSwitch: ++reads > 2 ? 'full-stop' : 'normal', dryRun: false }));
    expect((await stopped.lock()).why).toBe('full-stop');
    expect(guild.writes).toEqual([]);
    expect(await store.getChannelLock(G, CHANNEL)).toBeUndefined();
  });

  it('unlocks past a write Discord keeps rejecting, when that overwrite never changed', async () => {
    const { guild, store, lock, unlock } = setup();
    const before = guild.snapshot();
    guild.failing.add(MEMBER);
    expect((await lock()).status).toBe('failed');
    expect((await unlock()).status).toBe('applied');
    expect(guild.snapshot()).toEqual(before);
    expect(await store.getChannelLock(G, CHANNEL)).toBeUndefined();
  });

  it('keeps the bot and staff allowed while a deny the lock added cannot be removed', async () => {
    const { guild, lock, unlock } = setup();
    await lock();
    guild.failing.add(MEMBER);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await unlock()).status).toBe('failed');
      expect(guild.state.get(BOT)).toBeDefined();
      expect(guild.state.get(MODERATOR)).toBeDefined();
      expect(await guild.can(MOD)).toContain('SendMessages');
    }
  });

  it('gives a staff role nothing it did not hold', async () => {
    const guild = fakeGuild([role(MEMBER, P.SendMessages | P.CreatePublicThreads), role(TESTER, 0n, P.SendMessages)]);
    guild.roles.set(G, P.ViewChannel | P.SendMessagesInThreads);
    guild.roles.set(MODERATOR, P.SendMessages);
    const before = guild.snapshot();
    const staffBefore = await guild.can(MOD);
    const run = bot(guild, createMemoryStore());
    await run.lock();
    // The moderator role holds SendMessages itself and SendMessagesInThreads through @everyone; no more.
    expect(guild.state.get(MODERATOR)).toEqual(role(MODERATOR, P.SendMessages | P.SendMessagesInThreads));
    expect(guild.state.get(TESTER)).toEqual(role(TESTER, P.SendMessagesInThreads, P.SendMessages));
    expect(await guild.can(MOD)).toContain('SendMessages');
    expect(staffBefore).toEqual(expect.arrayContaining(await guild.can(MOD)));
    // The edge this leaves: the Tester role's own overwrite denies sending, so only the Member role's allow let QA
    // send, and the lock removes that.
    expect(await guild.can(QA)).not.toContain('SendMessages');
    await run.unlock();
    expect(guild.snapshot()).toEqual(before);
  });

  it('says when a channel synced with its category is not after unlock', async () => {
    for (const changed of [false, true]) {
      const { guild, execute, modLog } = setup();
      guild.category.overwrites = START;
      await execute('lock');
      if (changed) guild.category.overwrites = [...START.filter((o) => o.id !== MEMBER), role(MEMBER, 0n, P.ViewChannel)];
      await execute('unlock');
      expect(modLog.at(-1)!.includes('do not now')).toBe(changed);
      // Never synced back by the bot.
      expect(guild.state.get(MEMBER)!.deny).toBe(P.AttachFiles);
    }
  });

  const metadata = (value: string) => Object.fromEntries(ALL.map((p) => [`lockReplaced.${p}`, value]));
  const v025 = (store: MemoryStore, key: string, data: Record<string, string>) =>
    store.createCase(key, { ...caseOf('lock'), reason: 'raid', metadata: data });

  it('takes the first recorded state when later v0.2.5 lock cases have none or only the lock’s deny', async () => {
    const locked = [role(G, 0n, POSTING), ...START.slice(1)];
    for (const later of [[{}], [{}, metadata('deny')]]) {
      const { guild, store, lock, unlock } = setup(locked);
      await v025(store, 'first', metadata('allow'));
      for (const [i, data] of later.entries()) await v025(store, `later-${i}`, data);
      await lock();
      await unlock();
      expect(guild.state.get(G)).toEqual(role(G, POSTING));
    }
  });

  it('says so instead of silently keeping a deny as the original when no case recorded it', async () => {
    const locked = [role(G, 0n, POSTING), ...START.slice(1)];
    for (const cases of [[{}], [{}, metadata('deny')]]) {
      const { store, execute, modLog } = setup(locked);
      for (const [i, data] of cases.entries()) await v025(store, `case-${i}`, data);
      await execute('lock');
      expect(modLog.at(-1)).toContain('did not record what @everyone held');
      await execute('unlock');
      expect(modLog.at(-1)).toContain('did not record what @everyone held');
    }
    const bare = setup(locked);
    await v025(bare.store, 'case', {});
    expect((await bare.unlock()).detail).toEqual({ result: 'not-locked', priorUnknown: true });
    expect(bare.guild.writes).toEqual([]);
  });

  it('does not replay a v0.2.5 lock when the unlock case never saved, and still reads a newer one', async () => {
    const guild = fakeGuild([role(G, 0n, POSTING), ...START.slice(1)]);
    const store = createMemoryStore();
    await v025(store, 'first', metadata('allow'));
    await bot(guild, {
      ...store,
      createCase: async () => {
        throw new Error('connection reset');
      },
    }).unlock();
    // A moderator's fresh deny stays.
    guild.state.get(G)!.allow = 0n;
    guild.state.get(G)!.deny = P.SendMessages;
    const run = bot(guild, store);
    expect((await run.unlock()).detail).toEqual({ result: 'not-locked' });
    expect(guild.state.get(G)).toEqual(role(G, 0n, P.SendMessages));
    // Rolled back and locked again by v0.2.5: that newer case does unlock.
    await v025(store, 'second', metadata('inherit'));
    expect((await run.unlock()).status).toBe('applied');
    expect(guild.state.get(G)).toEqual(role(G));
  });

  it('warns that a reconstructed original may be wrong when an earlier lock case recorded nothing', async () => {
    // One bit was changed by hand before v0.2.5 locked again: the later case is not all denies.
    const { store, execute, modLog } = setup([role(G, 0n, POSTING), ...START.slice(1)]);
    await v025(store, 'first', {});
    await v025(store, 'second', { ...metadata('deny'), 'lockReplaced.SendMessages': 'allow' });
    const reply = replyFor({ content: 'Unlocked.', ephemeral: true }, await execute('unlock'));
    expect(modLog.at(-1)).toContain('may not be the original');
    expect(reply.content).toContain('may not be the original');
  });

  it('removes an overwrite the lock created even when its four bits were already cleared by hand', async () => {
    const { guild, lock, unlock } = setup();
    const before = guild.snapshot();
    await lock();
    guild.state.set(MODERATOR, role(MODERATOR));
    expect((await unlock()).status).toBe('applied');
    expect(guild.snapshot()).toEqual(before);
  });

  it('tells the moderator about category sync and an unknown original when the mod-log post fails', async () => {
    for (const legacy of [false, true]) {
      const start = legacy ? [role(G, 0n, POSTING), ...START.slice(1)] : START;
      const { guild, store } = setup(start);
      guild.category.overwrites = start;
      if (legacy) {
        await v025(store, 'first', {});
        await v025(store, 'second', metadata('allow'));
      }
      const discord = createDiscordJsPort(guild.connect());
      const executor = createExecutor({
        discord: {
          ...discord,
          sendMessage: async () => {
            throw new Error('missing access');
          },
        },
        store,
        mode: async () => ({ killSwitch: 'normal', dryRun: false }),
        reportQueue: { channelId: MOD_LOG, render: () => ({ content: '' }) },
      });
      const run = async (type: 'lock' | 'unlock') => replyFor({ content: 'Done.', ephemeral: true }, await executor.execute(command(type), 'manual')).content;
      await run('lock');
      guild.category.overwrites = [role(G, 0n, P.ViewChannel)];
      const reply = await run('unlock');
      expect(reply).toContain('mod-log post failed');
      expect(reply).toContain(legacy ? 'may not be the original' : 'do not now');
    }
  });

  it('reads the kill switch before every overwrite write and stays recoverable', async () => {
    for (const type of ['lock', 'unlock'] as const) {
      // Full-stop turns on during the fetch that precedes write number `stopAt`.
      for (const stopAt of [1, 2, 4]) {
        const guild = fakeGuild(START);
        const store = createMemoryStore();
        const before = guild.snapshot();
        let stop = false;
        if (type === 'unlock') await bot(guild, store).lock();
        const done = guild.writes.length;
        guild.hooks.afterChannelRead = () => {
          // On the first channel read after write number stopAt - 1.
          if (guild.writes.length - done === stopAt - 1) stop = true;
        };
        const run = bot(guild, store, async () => ({ killSwitch: stop ? 'full-stop' : 'normal', dryRun: false }));
        const outcome = await run[type]();
        expect(guild.writes.length - done, `${type} ${stopAt}`).toBeLessThanOrEqual(stopAt - 1);
        expect(outcome.status).toBe(guild.writes.length === done ? 'skipped' : 'failed');
        guild.hooks.afterChannelRead = undefined;
        stop = false;
        await bot(guild, store).unlock();
        expect(guild.snapshot()).toEqual(before);
      }
    }
  });

  it('points a thread at its parent channel', async () => {
    const { guild, execute } = setup();
    for (const type of ['lock', 'unlock'] as const) {
      expect((await execute(type, THREAD)).outcomes[0]!.detail).toEqual({ result: 'thread', parentId: CHANNEL });
    }
    expect(guild.writes).toEqual([]);
  });

  it('tells the moderator what to do about a partly applied lock or unlock', async () => {
    const { guild, execute, modLog } = setup();
    guild.failing.add(MEMBER);
    const locked = replyFor({ content: 'Locked.', ephemeral: true }, await execute('lock'));
    expect(locked.content).toBe(LOCK_INCOMPLETE_REPLY);
    guild.failing.clear();
    await execute('lock');
    guild.failing.add(MEMBER);
    expect(replyFor({ content: 'Unlocked.', ephemeral: true }, await execute('unlock')).content).toBe(UNLOCK_INCOMPLETE_REPLY);
    expect(modLog).toHaveLength(1);
  });

  it('serializes concurrent locks', async () => {
    const { guild, lock, unlock } = setup();
    const before = guild.snapshot();
    await Promise.all([lock(), lock()]);
    await unlock();
    expect(guild.snapshot()).toEqual(before);
  });
});
