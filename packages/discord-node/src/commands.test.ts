import type { CommandSpec } from '@dctk/core';
import { ApplicationCommandOptionType, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { commandJson, registerGuildCommands } from './commands.js';

const ban: CommandSpec = {
  name: 'ban',
  description: 'Ban a member',
  access: 'moderator',
  options: [
    { name: 'delete_message_days', description: 'Days of messages to delete', type: 'integer', minValue: 0, maxValue: 7 },
    { name: 'user', description: 'Who', type: 'user', required: true },
    { name: 'reason', description: 'Why', type: 'string', required: true, maxLength: 500 },
  ],
};

const report: CommandSpec = {
  name: 'report',
  description: 'Report a member to staff',
  access: 'everyone',
  options: [{ name: 'user', description: 'Who', type: 'user', required: true }],
};

const killswitch: CommandSpec = {
  name: 'killswitch',
  description: 'Pause the bot',
  access: 'moderator',
  subcommands: [
    { name: 'status', description: 'Show the state' },
    {
      name: 'set',
      description: 'Change the state',
      options: [
        { name: 'state', description: 'New state', type: 'string', required: true, choices: [{ name: 'Full stop', value: 'full-stop' }] },
        { name: 'reason', description: 'Why', type: 'string', required: true },
      ],
    },
  ],
};

describe('commandJson', () => {
  it('turns a spec into registration JSON with required options first', () => {
    const json = commandJson(ban);
    expect(json.name).toBe('ban');
    expect(json.options?.map((o) => [o.name, o.type, o.required])).toEqual([
      ['user', ApplicationCommandOptionType.User, true],
      ['reason', ApplicationCommandOptionType.String, true],
      ['delete_message_days', ApplicationCommandOptionType.Integer, false],
    ]);
    expect(json.options?.[1]).toMatchObject({ max_length: 500 });
    expect(json.options?.[2]).toMatchObject({ min_value: 0, max_value: 7 });
  });

  it('hides moderator commands from members without Timeout Members, and not member commands', () => {
    expect(commandJson(ban).default_member_permissions).toBe(PermissionFlagsBits.ModerateMembers.toString());
    expect(commandJson(report).default_member_permissions).toBeNull();
  });

  it('builds subcommands with their options and choices', () => {
    const json = commandJson(killswitch);
    expect(json.options?.map((o) => [o.name, o.type])).toEqual([
      ['status', ApplicationCommandOptionType.Subcommand],
      ['set', ApplicationCommandOptionType.Subcommand],
    ]);
    expect(json.options?.[1]).toMatchObject({ options: [{ name: 'state', choices: [{ name: 'Full stop', value: 'full-stop' }] }, { name: 'reason' }] });
  });

  it('rejects specs Discord would reject', () => {
    expect(() => commandJson({ ...report, name: 'Report' })).toThrow(/lowercase/);
    expect(() => commandJson({ ...report, description: '' })).toThrow(/description/);
    expect(() => commandJson({ ...killswitch, options: report.options })).toThrow(/both/);
  });
});

describe('registerGuildCommands', () => {
  it('puts every command to the guild route', async () => {
    const puts: { route: string; body: unknown }[] = [];
    await registerGuildCommands({
      applicationId: '200000000000000001',
      guildId: '100000000000000001',
      commands: [ban, report],
      rest: { put: async (route, { body }) => void puts.push({ route, body }) },
    });
    expect(puts).toHaveLength(1);
    expect(puts[0]?.route).toBe('/applications/200000000000000001/guilds/100000000000000001/commands');
    expect((puts[0]?.body as { name: string }[]).map((c) => c.name)).toEqual(['ban', 'report']);
  });

  it('refuses duplicate names', async () => {
    await expect(
      registerGuildCommands({ applicationId: '1', guildId: '2', commands: [ban, ban], rest: { put: async () => undefined } }),
    ).rejects.toThrow(/twice/);
  });
});
