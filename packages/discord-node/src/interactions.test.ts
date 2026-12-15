import { componentCustomId, type CommandHandler, type ComponentSpec, type Effect, type InteractionContext } from '@dctk/core';
import { createMemoryReadPort, createMemoryStore } from '@dctk/core/testing';
import { ApplicationCommandOptionType, ComponentType, MessageFlags, type Interaction } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { EffectOutcome } from '@dctk/core';
import type { Executor } from './executor.js';
import { toMemberJoined, toMessageCreated } from './gateway-events.js';
import {
  createInteractionRouter,
  DRY_RUN_NOTE,
  FULL_STOP_REPLY,
  NOT_APPLIED_REPLY,
  REPORT_COOLDOWN_REPLY,
  toCommandInvoked,
  type CommandInteractionLike,
  type GuildMemberLike,
} from './interactions.js';

const GUILD = '100000000000000001';
const BOT = '300000000000000001';
const OWNER = '300000000000000002';
const MOD_ROLE = '400000000000000001';

const member = (id: string, roles: Record<string, number>): GuildMemberLike => ({
  id,
  roles: {
    cache: new Map(Object.entries({ [GUILD]: 0, ...roles })),
    highest: { position: Math.max(0, ...Object.values(roles)) },
  },
});

const rolePositions = new Map<string, { position: number }>([
  [MOD_ROLE, { position: 20 }],
  ['400000000000000002', { position: 3 }],
]);

function base(actor: GuildMemberLike, botMember: GuildMemberLike | null = member(BOT, { '400000000000000009': 10 })) {
  return {
    id: '900000000000000001',
    guildId: GUILD,
    channelId: '500000000000000001',
    createdAt: new Date('2026-12-15T12:00:00Z'),
    member: actor,
    guild: { id: GUILD, ownerId: OWNER, roles: { cache: rolePositions }, members: { me: botMember } },
    client: { user: { id: BOT } },
  };
}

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
  it('normalizes options, actor and member facts for every user option', () => {
    const interaction: CommandInteractionLike = {
      ...base(member('300000000000000003', { [MOD_ROLE]: 20 })),
      commandName: 'case',
      options: {
        data: [
          {
            name: 'lookup',
            type: ApplicationCommandOptionType.Subcommand,
            options: [
              { name: 'user', type: ApplicationCommandOptionType.User, value: '300000000000000004', user: { id: '300000000000000004', bot: false }, member: member('300000000000000004', { '400000000000000002': 3 }) },
              { name: 'other', type: ApplicationCommandOptionType.User, value: '300000000000000005', user: { id: '300000000000000005', bot: true }, member: { roles: [GUILD, MOD_ROLE] } },
              { name: 'gone', type: ApplicationCommandOptionType.User, value: '300000000000000006', user: { id: '300000000000000006', bot: false } },
              { name: 'reason', type: ApplicationCommandOptionType.String, value: 'spam' },
              { name: 'days', type: ApplicationCommandOptionType.Integer, value: 2 },
            ],
          },
        ],
      },
    };
    const event = toCommandInvoked(interaction);
    expect(event).toMatchObject({
      kind: 'command.invoked',
      interactionId: '900000000000000001',
      commandName: 'case',
      subcommand: 'lookup',
      options: { user: '300000000000000004', other: '300000000000000005', gone: '300000000000000006', reason: 'spam', days: 2 },
      actor: { userId: '300000000000000003', roleIds: [MOD_ROLE], isGuildOwner: false },
      guildOwnerId: OWNER,
      botUserId: BOT,
      botHighestRolePosition: 10,
    });
    expect(event.members).toEqual({
      user: { userId: '300000000000000004', roleIds: ['400000000000000002'], highestRolePosition: 3, isBot: false, inGuild: true },
      other: { userId: '300000000000000005', roleIds: [MOD_ROLE], highestRolePosition: 20, isBot: true, inGuild: true },
      gone: { userId: '300000000000000006', roleIds: [], highestRolePosition: 0, isBot: false, inGuild: false },
    });
  });

  it('marks the owner and falls back to position 0 when the bot member is not cached', () => {
    const event = toCommandInvoked({ ...base(member(OWNER, {}), null), commandName: 'warn', options: { data: [] } });
    expect(event.actor.isGuildOwner).toBe(true);
    expect(event.botHighestRolePosition).toBe(0);
    expect(event.subcommand).toBeUndefined();
  });
});

// -------------------------------------------------------------------------------------------------------------
// Router, with fake interactions and a fake executor

type Call = [string, unknown];

function fakeInteraction(kind: 'command' | 'button' | 'modal', extra: Record<string, unknown>) {
  const calls: Call[] = [];
  const record = (name: string) => async (arg?: unknown) => void calls.push([name, arg]);
  const interaction = {
    ...base(member('300000000000000003', { [MOD_ROLE]: 20 })),
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isModalSubmit: () => kind === 'modal',
    inCachedGuild: () => true,
    replied: false,
    deferred: false,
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

const warnEffect: Effect = { kind: 'untimeoutMember', idempotencyKey: 'i:untimeout', reason: 'r', guildId: GUILD, userId: '3' };
const dm: Effect = { kind: 'notifyUser', idempotencyKey: 'i:dm', reason: 'r', guildId: GUILD, userId: '3', text: 'hi' };

function setup(outcomes: EffectOutcome[], handler?: CommandHandler) {
  const store = createMemoryStore();
  const executed: Effect[][] = [];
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
      untimeout: handler ?? (async () => ({ effects: [warnEffect], reply: { content: 'Timeout removed.', ephemeral: false } })),
      lookup: async () => ({ effects: [], reply: { content: 'Case #1', ephemeral: true } }),
    },
    components,
    componentHandlers: {
      'report.claim': async (event) => {
        seen.push(event);
        return { effects: [warnEffect], reply: { content: 'Claimed.', ephemeral: true } };
      },
      'report.resolve-form': async (event) => {
        seen.push(event);
        return { effects: [], reply: { content: 'Resolved.', ephemeral: true } };
      },
    },
    onError: () => undefined,
  });
  return { router, executed, seen };
}

describe('createInteractionRouter', () => {
  it('answers a command with no effects directly, ephemeral as asked, with mentions off', async () => {
    const { router, executed } = setup([]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'lookup' });
    await router(interaction);
    expect(executed).toEqual([]);
    expect(calls).toEqual([['reply', { content: 'Case #1', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }]]);
  });

  it('defers, runs the effects as manual, then edits in the handler reply', async () => {
    const { router, executed } = setup([{ effect: warnEffect, status: 'applied' }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(executed).toEqual([[warnEffect]]);
    expect(calls).toEqual([
      ['deferReply', {}],
      ['editReply', { content: 'Timeout removed.', allowedMentions: { parse: [] } }],
    ]);
  });

  it('replaces the reply in full-stop and keeps it private', async () => {
    const { router } = setup([{ effect: warnEffect, status: 'skipped', why: 'full-stop' }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls).toEqual([
      ['deferReply', {}],
      ['deleteReply', undefined],
      ['followUp', { content: FULL_STOP_REPLY, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }],
    ]);
  });

  it('does not claim success when an effect failed, and says so privately', async () => {
    const { router } = setup([{ effect: warnEffect, status: 'failed', error: new Error('Missing Permissions') }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls.map((c) => c[0])).toEqual(['deferReply', 'deleteReply', 'followUp']);
    expect(calls[2]?.[1]).toMatchObject({ content: NOT_APPLIED_REPLY, flags: MessageFlags.Ephemeral });
  });

  it('ignores a failed DM and marks a dry run', async () => {
    const { router } = setup([{ effect: warnEffect, status: 'skipped', why: 'dry-run' }, { effect: dm, status: 'failed', error: new Error('Cannot send messages to this user') }]);
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(calls[1]).toEqual(['editReply', { content: `Timeout removed.\n${DRY_RUN_NOTE}`, allowedMentions: { parse: [] } }]);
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
  });

  it('answers a throwing handler privately and runs nothing', async () => {
    const { router, executed } = setup([], async () => {
      throw new Error('boom');
    });
    const { interaction, calls } = fakeInteraction('command', { commandName: 'untimeout' });
    await router(interaction);
    expect(executed).toEqual([]);
    expect(calls[0]?.[1]).toMatchObject({ flags: MessageFlags.Ephemeral });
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
    const { router, seen, executed } = setup([{ effect: warnEffect, status: 'applied' }]);
    const modal = fakeInteraction('modal', {
      customId: 'report.resolve-form:900000000000000042',
      fields: { fields: new Map([['reason', { type: ComponentType.TextInput, customId: 'reason', value: 'handled in DMs' }]]) },
    });
    await router(modal.interaction);
    expect(seen[0]).toMatchObject({ kind: 'component.invoked', customId: 'report.resolve-form:900000000000000042', fields: { reason: 'handled in DMs' } });

    const button = fakeInteraction('button', { customId: 'report.claim:900000000000000042' });
    await router(button.interaction);
    expect(seen[1]).toMatchObject({ customId: 'report.claim:900000000000000042', fields: {}, actor: { roleIds: [MOD_ROLE] } });
    expect(executed).toEqual([[warnEffect]]);
  });

  it('answers a stale button privately', async () => {
    const { router } = setup([]);
    const { interaction, calls } = fakeInteraction('button', { customId: 'gone.button:1' });
    await router(interaction);
    expect(calls[0]?.[1]).toMatchObject({ content: expect.stringMatching(/no longer available/), flags: MessageFlags.Ephemeral });
  });
});
