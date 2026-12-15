import { componentCustomId, type CommandHandler, type ComponentSpec, type Effect, type EffectOutcome, type InteractionContext } from '@dctk/core';
import { createMemoryReadPort, createMemoryStore } from '@dctk/core/testing';
import { ApplicationCommandOptionType, ComponentType, MessageFlags, type Interaction } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { Executor } from './executor.js';
import { toMemberJoined, toMessageCreated } from './gateway-events.js';
import {
  createInteractionRouter,
  discordMemberLookup,
  DRY_RUN_NOTE,
  ERROR_REPLY,
  FULL_STOP_REPLY,
  NOT_APPLIED_REPLY,
  NOT_LOCKED_REPLY,
  REPORT_COOLDOWN_REPLY,
  toCommandInvoked,
  type CommandInteractionLike,
  type GuildMemberLike,
  type MemberLookup,
} from './interactions.js';
import { safeError, type SafeError } from './log.js';

const GUILD = '100000000000000001';
const BOT = '300000000000000001';
const OWNER = '300000000000000002';
const MOD = '300000000000000003';
const MOD_ROLE = '400000000000000001';
const LOW_ROLE = '400000000000000002';
const UNCACHED_ROLE = '400000000000000003';

/** A cached GuildMember: roles.cache holds only roles the guild cache knows; _roles is the raw list. */
const member = (id: string, rawRoles: string[], cachedRoles: string[] = rawRoles): GuildMemberLike & { _roles: string[] } => ({
  id,
  _roles: rawRoles,
  roles: { cache: new Map([GUILD, ...cachedRoles].map((r) => [r, {}])), highest: { position: 0 } },
});

const positions: Record<string, number | undefined> = { [MOD_ROLE]: 20, [LOW_ROLE]: 3 };

const BOT_ROLE = '400000000000000009';
positions[BOT_ROLE] = 10;

/**
 * A lookup over fixed data: members by user ID (null = not in the guild; absent = lookup failed). The bot holds
 * BOT_ROLE (position 10) unless `bot` is null (unknown).
 */
function lookup(members: Record<string, string[] | null>, bot: string[] | null = [BOT_ROLE]): MemberLookup {
  const all: Record<string, string[] | null> = { ...members, ...(bot ? { [BOT]: bot } : {}) };
  return {
    async member(userId) {
      if (!(userId in all)) return undefined;
      const roles = all[userId];
      return roles === null || roles === undefined ? { inGuild: false } : { inGuild: true, roleIds: roles };
    },
    async rolePositions(roleIds) {
      return new Map(roleIds.flatMap((id) => (positions[id] === undefined ? [] : [[id, positions[id]] as const])));
    },
  };
}

function base(actor: GuildMemberLike = member(MOD, [MOD_ROLE])) {
  return {
    id: '900000000000000001',
    guildId: GUILD,
    channelId: '500000000000000001',
    createdAt: new Date('2026-12-15T12:00:00Z'),
    member: actor,
    guild: { id: GUILD, ownerId: OWNER },
    client: { user: { id: BOT } },
  };
}

const userOption = (name: string, id: string, bot = false) => ({
  name,
  type: ApplicationCommandOptionType.User,
  value: id,
  user: { id, bot },
});

describe('gateway normalization', () => {
  const message = {
    id: '600000000000000001',
    guildId: GUILD,
    channelId: '500000000000000001',
    author: { id: '300000000000000010', bot: false },
    content: 'private words',
    mentions: { everyone: true, users: { size: 3 }, roles: { size: 1 } },
    createdAt: new Date('2026-12-15T12:00:00Z'),
  };

  it('keeps metadata only unless Message Content is on, with a stable event ID', () => {
    const event = toMessageCreated(message, { messageContent: false });
    expect(event).toMatchObject({ eventId: 'message.created:600000000000000001', authorId: '300000000000000010', mentionCount: 5 });
    expect(event && 'content' in event).toBe(false);
    expect(toMessageCreated(message, { messageContent: false })?.eventId).toBe(event?.eventId);
    expect(toMessageCreated(message, { messageContent: true })?.content).toBe('private words');
    expect(toMessageCreated({ ...message, guildId: null }, { messageContent: false })).toBeUndefined();
  });

  it('gives a replayed join the same ID and a rejoin a new one', () => {
    const join = { guild: { id: GUILD }, user: { id: '300000000000000010', createdAt: new Date('2026-01-01') }, joinedTimestamp: 1_000 };
    expect(toMemberJoined(join).eventId).toBe(toMemberJoined(join).eventId);
    expect(toMemberJoined({ ...join, joinedTimestamp: 2_000 }).eventId).not.toBe(toMemberJoined(join).eventId);
  });
});

describe('toCommandInvoked', () => {
  it('normalizes options, actor and fresh member facts for every user option', async () => {
    const interaction: CommandInteractionLike = {
      ...base(),
      commandName: 'case',
      options: {
        data: [
          {
            name: 'lookup',
            type: ApplicationCommandOptionType.Subcommand,
            options: [
              userOption('user', '300000000000000004'),
              userOption('other', '300000000000000005', true),
              userOption('gone', '300000000000000006'),
              { name: 'reason', type: ApplicationCommandOptionType.String, value: 'spam' },
              { name: 'days', type: ApplicationCommandOptionType.Integer, value: 2 },
            ],
          },
        ],
      },
    };
    const event = await toCommandInvoked(
      interaction,
      lookup({ '300000000000000004': [GUILD, LOW_ROLE], '300000000000000005': [MOD_ROLE], '300000000000000006': null }),
    );
    expect(event).toMatchObject({
      kind: 'command.invoked',
      interactionId: '900000000000000001',
      commandName: 'case',
      subcommand: 'lookup',
      options: { user: '300000000000000004', other: '300000000000000005', gone: '300000000000000006', reason: 'spam', days: 2 },
      actor: { userId: MOD, roleIds: [MOD_ROLE], isGuildOwner: false },
      guildOwnerId: OWNER,
      botUserId: BOT,
      botHighestRolePosition: 10,
    });
    expect(event.members).toEqual({
      user: { userId: '300000000000000004', roleIds: [LOW_ROLE], highestRolePosition: 3, isBot: false, inGuild: true },
      other: { userId: '300000000000000005', roleIds: [MOD_ROLE], highestRolePosition: 20, isBot: true, inGuild: true },
      gone: { userId: '300000000000000006', roleIds: [], highestRolePosition: 0, isBot: false, inGuild: false },
    });
  });

  it('fails closed when membership or a role position cannot be confirmed', async () => {
    const interaction: CommandInteractionLike = {
      ...base(),
      commandName: 'warn',
      options: { data: [userOption('unknown', '300000000000000007'), userOption('uncached', '300000000000000008')] },
    };
    const event = await toCommandInvoked(interaction, lookup({ '300000000000000008': [LOW_ROLE, UNCACHED_ROLE] }));
    expect(event.members['unknown']).toEqual({
      userId: '300000000000000007',
      roleIds: [],
      highestRolePosition: Number.MAX_SAFE_INTEGER,
      isBot: false,
      inGuild: true,
      incomplete: true,
    });
    expect(event.members['uncached']).toMatchObject({ roleIds: [LOW_ROLE, UNCACHED_ROLE], highestRolePosition: Number.MAX_SAFE_INTEGER, incomplete: true });
  });

  it("keeps every actor role ID, even one missing from the guild's role cache", async () => {
    const interaction: CommandInteractionLike = { ...base(member(MOD, [MOD_ROLE, UNCACHED_ROLE], [MOD_ROLE])), commandName: 'warn', options: { data: [] } };
    expect((await toCommandInvoked(interaction, lookup({}))).actor.roleIds).toEqual([MOD_ROLE, UNCACHED_ROLE]);
  });

  it('marks the owner and uses position 0 when the bot member is unknown', async () => {
    const interaction: CommandInteractionLike = { ...base(member(OWNER, [])), commandName: 'warn', options: { data: [] } };
    const event = await toCommandInvoked(interaction, lookup({}, null));
    expect(event.actor.isGuildOwner).toBe(true);
    expect(event.botHighestRolePosition).toBe(0);
    expect(event.subcommand).toBeUndefined();
  });
});

// -------------------------------------------------------------------------------------------------------------
// Router, with fake interactions and a fake executor

type Call = [string, unknown];

function fakeInteraction(kind: 'command' | 'button' | 'modal', extra: Record<string, unknown>, failing: readonly string[] = []) {
  const calls: Call[] = [];
  const record = (name: string) => async (arg?: unknown) => {
    if (failing.includes(name)) throw Object.assign(new Error('https://discord.com/api/webhooks/1/secret-token body: private words'), { name: 'DiscordAPIError', code: 10062, status: 404 });
    calls.push([name, arg]);
  };
  const interaction = {
    ...base(),
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isModalSubmit: () => kind === 'modal',
    inCachedGuild: () => true,
    reply: record('reply'),
    deferReply: record('deferReply'),
    editReply: record('editReply'),
    deleteReply: record('deleteReply'),
    followUp: record('followUp'),
    showModal: record('showModal'),
    options: { data: [] },
    ...extra,
  };
  return { interaction: interaction as unknown as Interaction, calls };
}

const untimeout: Effect = { kind: 'untimeoutMember', idempotencyKey: 'i:untimeout', reason: 'r', guildId: GUILD, userId: '3' };
const dm: Effect = { kind: 'notifyUser', idempotencyKey: 'i:dm', reason: 'r', guildId: GUILD, userId: '3', text: 'hi' };
const DEFER: Call = ['deferReply', { flags: MessageFlags.Ephemeral }];
const edit = (content: string): Call => ['editReply', { content, allowedMentions: { parse: [] } }];

function setup(outcomes: EffectOutcome[], handler?: CommandHandler) {
  const store = createMemoryStore();
  const executed: Effect[][] = [];
  const logged: SafeError[] = [];
  const executor: Executor = {
    async execute(effects, origin) {
      expect(origin).toBe('manual');
      executed.push([...effects]);
      return { run: [], skipped: [], outcomes, failed: outcomes.flatMap((o) => (o.status === 'failed' ? [{ effect: o.effect, error: o.error }] : [])) };
    },
  };
  const context: InteractionContext<unknown> = { config: {}, clock: { now: () => new Date() }, read: createMemoryReadPort(store) };
  const components: ComponentSpec[] = [
    { kind: 'button', id: 'report.resolve', opensModal: 'report.resolve-form' },
    { kind: 'modal', id: 'report.resolve-form', title: 'Resolve', fields: [{ id: 'reason', label: 'Reason', style: 'paragraph', required: true, maxLength: 500 }] },
    { kind: 'button', id: 'report.claim' },
  ];
  const seen: unknown[] = [];
  const router = createInteractionRouter({
    guildId: GUILD,
    context,
    executor,
    commandHandlers: {
      untimeout: handler ?? (async () => ({ effects: [untimeout], reply: { content: 'Timeout removed.', ephemeral: false } })),
      lookup: async () => ({ effects: [], reply: { content: 'Case #1', ephemeral: true } }),
    },
    components,
    componentHandlers: {
      'report.claim': async (event) => {
        seen.push(event);
        return { effects: [untimeout], reply: { content: 'Claimed.', ephemeral: true } };
      },
      'report.resolve-form': async (event) => {
        seen.push(event);
        return { effects: [], reply: { content: 'Resolved.', ephemeral: true } };
      },
    },
    onError: (e) => logged.push(e),
    memberLookup: () => lookup({}),
  });
  return { router, executed, seen, logged };
}

describe('createInteractionRouter', () => {
  it('acknowledges privately before any reads, then edits in a private answer', async () => {
    const { router, executed } = setup([]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'lookup' });
    await router(interaction);
    expect(executed).toEqual([]);
    expect(calls).toEqual([DEFER, edit('Case #1')]);
  });

  it('posts a public success reply as a follow-up only after the effects ran', async () => {
    const { router, executed } = setup([{ effect: untimeout, status: 'applied' }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(executed).toEqual([[untimeout]]);
    expect(calls).toEqual([DEFER, ['deleteReply', undefined], ['followUp', { content: 'Timeout removed.', allowedMentions: { parse: [] } }]]);
  });

  it('answers full-stop privately', async () => {
    const { router } = setup([{ effect: untimeout, status: 'skipped', why: 'full-stop' }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit(FULL_STOP_REPLY)]);
  });

  it('judges an in-batch repeat by the original effect (round 3)', async () => {
    const { router } = setup([
      { effect: untimeout, status: 'applied' },
      { effect: untimeout, status: 'skipped', why: 'duplicate' },
    ]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, ['deleteReply', undefined], ['followUp', { content: 'Timeout removed.', allowedMentions: { parse: [] } }]]);

    const failed = setup([
      { effect: untimeout, status: 'failed', error: new Error('Missing Permissions') },
      { effect: untimeout, status: 'skipped', why: 'duplicate' },
    ]);
    const second = fakeInteraction('command', { commandName: 'untimeout' });
    await failed.router(second.interaction);
    expect(second.calls).toEqual([DEFER, edit(NOT_APPLIED_REPLY)]);
  });

  it('does not claim success for a repeat whose original is not in the batch (round 3)', async () => {
    const { router } = setup([{ effect: untimeout, status: 'skipped', why: 'duplicate' }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit(NOT_APPLIED_REPLY)]);
  });

  it('does not claim success when an effect failed', async () => {
    const { router } = setup([{ effect: untimeout, status: 'failed', error: new Error('Missing Permissions') }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit(NOT_APPLIED_REPLY)]);
  });

  it('ignores a failed DM and marks a dry run', async () => {
    const { router } = setup([
      { effect: untimeout, status: 'skipped', why: 'dry-run' },
      { effect: dm, status: 'failed', error: new Error('Cannot send messages to this user') },
    ]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls.at(-1)).toEqual(['followUp', { content: `Timeout removed.\n${DRY_RUN_NOTE}`, allowedMentions: { parse: [] } }]);
  });

  it('reports a case saved without its mod-log post privately, with its number', async () => {
    const recordCase: Effect = {
      kind: 'recordCase',
      idempotencyKey: 'i:case',
      reason: 'r',
      case: { guildId: GUILD, type: 'untimeout', targetUserId: '3', actorId: MOD, ruleId: null, channelId: null, messageLink: null, expiresAt: null, metadata: {} },
      modLog: { channelId: '2', summary: 's' },
    };
    const { router } = setup([
      { effect: untimeout, status: 'applied' },
      { effect: recordCase, status: 'applied', detail: { caseNumber: 7 }, error: new Error('Missing Access') },
    ]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit('Timeout removed.\nSaved as case #7, but the mod-log post failed: staff will not see it in the mod-log.')]);
  });

  it('maps store refusals to plain replies and keeps a folded report acknowledged', async () => {
    const submit: Effect = {
      kind: 'submitReport',
      idempotencyKey: 'i:report',
      reason: 'spam',
      report: { reportId: 'i', guildId: GUILD, reporterId: '3', reportedUserId: '4', messageLink: null },
      policy: { cooldownSeconds: 300, duplicateWindowSeconds: 3600 },
    };
    const queue: Effect = { kind: 'postReportQueueItem', idempotencyKey: 'i:queue', reason: 'spam', dependsOn: 'i:report', guildId: GUILD, reportId: 'i', channelId: '5', text: 'Report' };
    const ack = async () => ({ effects: [submit, queue], reply: { content: 'Thanks, staff will review it.', ephemeral: true } });
    const run = async (detail: EffectOutcome['detail']) => {
      const { router } = setup(
        [
          { effect: submit, status: 'refused', detail },
          { effect: queue, status: 'skipped', why: 'dependency-skipped' },
        ],
        ack,
      );
      const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
      await router(interaction);
      return calls.at(-1)?.[1];
    };
    expect(await run({ result: 'cooldown' })).toMatchObject({ content: REPORT_COOLDOWN_REPLY });
    expect(await run({ result: 'folded', into: 'h' })).toMatchObject({ content: 'Thanks, staff will review it.' });
    expect(await run({ result: 'conflict', status: 'resolved' })).toMatchObject({ content: 'Nothing changed: that report is already resolved.' });
    expect(await run({ result: 'not-locked' })).toMatchObject({ content: NOT_LOCKED_REPLY });
    expect(await run({ result: 'conflict', current: 'full-stop' })).toMatchObject({ content: expect.stringMatching(/kill switch .* now full-stop/) });
  });

  it('answers a throwing handler privately, runs nothing, and logs only sanitized facts', async () => {
    const { router, executed, logged } = setup([], async () => {
      throw Object.assign(new Error('insert into reports values ($1) -- params: ["private reason"]'), { name: 'DrizzleQueryError' });
    });
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(executed).toEqual([]);
    expect(calls).toEqual([DEFER, edit(ERROR_REPLY)]);
    expect(logged).toEqual([{ operation: '/untimeout handler', name: 'DrizzleQueryError' }]);
    expect(JSON.stringify(logged)).not.toMatch(/private/);
  });

  it('never throws when a reply fails, and logs no URL, token or body', async () => {
    const { router, logged } = setup([]);
    const { interaction } = fakeInteraction('command', { commandName: 'lookup' }, ['deferReply']);
    await expect(router(interaction)).resolves.toBeUndefined();
    expect(logged).toEqual([{ operation: '/lookup response', name: 'DiscordAPIError', code: 10062, status: 404 }]);
  });

  it('refuses interactions from another guild and unknown commands', async () => {
    const { router } = setup([]);
    const other = fakeInteraction('command', { commandName: 'lookup', guildId: '100000000000000999' });
    await router(other.interaction);
    expect(other.calls[0]?.[1]).toMatchObject({ content: expect.stringMatching(/only in the community server/) });
    const unknown = fakeInteraction('command', { commandName: 'nope' });
    await router(unknown.interaction);
    expect(unknown.calls[0]?.[1]).toMatchObject({ content: 'Unknown command.' });
  });

  it('opens the modal for a button with opensModal, carrying the button argument', async () => {
    const { router, seen } = setup([]);
    const { interaction, calls } = fakeInteraction('button', { customId: componentCustomId('report.resolve', '900000000000000042') });
    await router(interaction);
    expect(seen).toEqual([]);
    expect(calls).toEqual([
      [
        'showModal',
        {
          custom_id: 'report.resolve-form:900000000000000042',
          title: 'Resolve',
          components: [
            { type: ComponentType.Label, label: 'Reason', component: { type: ComponentType.TextInput, custom_id: 'reason', style: 2, required: true, max_length: 500 } },
          ],
        },
      ],
    ]);
  });

  it('routes a modal submit with its field values, and a plain button to its handler', async () => {
    const { router, seen, executed } = setup([{ effect: untimeout, status: 'applied' }]);
    const modal = fakeInteraction('modal', {
      customId: 'report.resolve-form:900000000000000042',
      fields: { fields: new Map([['reason', { type: ComponentType.TextInput, customId: 'reason', value: 'handled in DMs' }]]) },
    });
    await router(modal.interaction);
    expect(seen[0]).toMatchObject({ kind: 'component.invoked', customId: 'report.resolve-form:900000000000000042', fields: { reason: 'handled in DMs' } });
    expect(modal.calls[0]).toEqual(DEFER);

    const button = fakeInteraction('button', { customId: 'report.claim:900000000000000042' });
    await router(button.interaction);
    expect(seen[1]).toMatchObject({ customId: 'report.claim:900000000000000042', fields: {}, actor: { roleIds: [MOD_ROLE] } });
    expect(executed).toEqual([[untimeout]]);
  });

  it('answers a stale button privately', async () => {
    const { router } = setup([]);
    const { interaction, calls } = fakeInteraction('button', { customId: 'gone.button:1' });
    await router(interaction);
    expect(calls[0]?.[1]).toMatchObject({ content: expect.stringMatching(/no longer available/), flags: MessageFlags.Ephemeral });
  });
});

describe('safeError', () => {
  it('keeps the operation, class name, Discord code and HTTP status only', () => {
    const error = Object.assign(new Error('Cannot send messages to this user: {"content":"private"}'), {
      name: 'DiscordAPIError',
      code: 50007,
      status: 403,
      url: 'https://discord.com/api/v10/channels/1/messages',
      requestBody: { json: { content: 'private' } },
    });
    expect(safeError('dm', error)).toEqual({ operation: 'dm', name: 'DiscordAPIError', code: 50007, status: 403 });
    expect(safeError('x', 'a string with private text')).toEqual({ operation: 'x', name: 'UnknownError' });
    expect(safeError('x', Object.assign(new Error('m'), { name: 'weird name with spaces', code: 'not safe: text' }))).toEqual({ operation: 'x', name: 'Error' });
  });
});

// -------------------------------------------------------------------------------------------------------------
// Fix round 2

describe('hierarchy facts from one role snapshot (round 2)', () => {
  it('ranks target and bot from the same snapshot, taken after the role fetch', async () => {
    // Before the fetch the cache knows the target's role at a stale position and not the bot's role at all.
    const SHARED = '400000000000000020';
    const cache = new Map<string, { position: number }>([[SHARED, { position: 5 }]]);
    const fetchAll = async () => {
      cache.set(SHARED, { position: 12 });
      cache.set(BOT_ROLE, { position: 12 });
      return cache;
    };
    const rest = new Map<string, string[]>([
      [`/guilds/${GUILD}/members/300000000000000004`, [SHARED]],
      [`/guilds/${GUILD}/members/${BOT}`, [BOT_ROLE]],
    ]);
    const interaction = {
      ...base(),
      commandName: 'warn',
      options: { data: [userOption('user', '300000000000000004')] },
      guild: { id: GUILD, ownerId: OWNER, roles: { cache, fetch: fetchAll } },
      client: { user: { id: BOT }, rest: { get: async (route: string) => ({ roles: rest.get(route) }) } },
    };
    const event = await toCommandInvoked(interaction, discordMemberLookup(interaction as never));
    expect(event.botHighestRolePosition).toBe(12);
    expect(event.members['user']).toMatchObject({ highestRolePosition: 12, inGuild: true });
    expect(event.members['user']?.incomplete).toBeUndefined();
  });

  it('gives a target sharing the bot top role the same rank, so >= refuses', async () => {
    const interaction: CommandInteractionLike = { ...base(), commandName: 'warn', options: { data: [userOption('user', '300000000000000004')] } };
    const event = await toCommandInvoked(interaction, lookup({ '300000000000000004': [BOT_ROLE] }));
    expect(event.members['user']?.highestRolePosition).toBe(event.botHighestRolePosition);
  });

  it('treats the bot as rank 0 when its own member cannot be read', async () => {
    const interaction: CommandInteractionLike = { ...base(), commandName: 'warn', options: { data: [userOption('user', '300000000000000004')] } };
    const event = await toCommandInvoked(interaction, lookup({ '300000000000000004': [LOW_ROLE] }, null));
    expect(event.botHighestRolePosition).toBe(0);
  });
});

describe('replies on replay and partial failure (round 2)', () => {
  const caseFieldsFor = { guildId: GUILD, type: 'ban' as const, targetUserId: '3', actorId: MOD, ruleId: null, channelId: null, messageLink: null, expiresAt: null, metadata: {} };
  const banEffect: Effect = { kind: 'banMember', idempotencyKey: 'i:ban', reason: 'r', guildId: GUILD, userId: '3', deleteMessageSeconds: 0 };
  const banCase: Effect = { kind: 'recordCase', idempotencyKey: 'i:case', reason: 'r', dependsOn: 'i:ban', case: caseFieldsFor, modLog: { channelId: '2', summary: 's' } };

  it('says not applied when a replayed ban had failed the first time', async () => {
    const { router } = setup(
      [
        { effect: banEffect, status: 'duplicate', alreadyApplied: false },
        { effect: banCase, status: 'skipped', why: 'dependency-skipped' },
      ],
      async () => ({ effects: [banEffect, banCase], reply: { content: 'Banned.', ephemeral: false } }),
    );
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit(NOT_APPLIED_REPLY)]);
  });

  it('answers a replay as its first run did when it had succeeded', async () => {
    const { router } = setup(
      [
        { effect: banEffect, status: 'duplicate', alreadyApplied: true },
        { effect: banCase, status: 'duplicate', alreadyApplied: true, detail: { caseNumber: 4 } },
      ],
      async () => ({ effects: [banEffect, banCase], reply: { content: 'Banned.', ephemeral: true } }),
    );
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit('Banned.')]);
  });

  it('names the saved case when the escalation mod-log post and the queue update both failed', async () => {
    const escalate: Effect = {
      kind: 'escalateReport',
      idempotencyKey: 'i:esc',
      reason: 'r',
      guildId: GUILD,
      reportId: 'r1',
      from: ['open'],
      case: { type: 'report-escalation', targetUserId: '3', actorId: MOD, ruleId: null, channelId: null, messageLink: null, expiresAt: null, metadata: {} },
      modLog: { channelId: '2', summary: 's' },
    };
    const card: Effect = { kind: 'updateReportQueueItem', idempotencyKey: 'i:card', reason: 'r', dependsOn: 'i:esc', guildId: GUILD, reportId: 'r1', channelId: '5', text: 't' };
    const { router } = setup(
      [
        { effect: escalate, status: 'applied', detail: { result: 'applied', caseNumber: 9 }, error: new Error('Missing Access') },
        { effect: card, status: 'failed', error: new Error('Missing Access') },
      ],
      async () => ({ effects: [escalate, card], reply: { content: 'Escalated.', ephemeral: true } }),
    );
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([DEFER, edit(`${NOT_APPLIED_REPLY}\nSaved as case #9.`)]);
  });
});
