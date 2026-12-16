import type { CommandOptionSpec, CommandOptionType, CommandSpec } from '@dctk/core';
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionContextType,
  PermissionFlagsBits,
  REST,
  Routes,
  type APIApplicationCommandBasicOption,
  type APIApplicationCommandSubcommandOption,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';

const OPTION_TYPE = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
} as const satisfies Record<CommandOptionType, ApplicationCommandOptionType>;

/**
 * Who sees a 'moderator' command by default: members with Manage Messages. Not Timeout Members, because a
 * server that locks native kick, timeout and ban down to the bot takes that permission away from its moderator
 * roles. Server admins can change this in Discord's settings, so it only hides the command; the handler's
 * moderator-role check is the real guard.
 */
export const MODERATOR_DEFAULT_PERMISSIONS = PermissionFlagsBits.ManageMessages;

const NAME = /^[-_\p{Ll}\p{Lo}\p{N}]{1,32}$/u;

function checkName(kind: string, name: string, description: string): void {
  if (!NAME.test(name)) throw new Error(`${kind} name "${name}" must be 1-32 lowercase letters, digits, - or _`);
  if (description.length < 1 || description.length > 100) throw new Error(`${kind} "${name}" needs a 1-100 character description`);
}

function optionJson(spec: CommandOptionSpec): APIApplicationCommandBasicOption {
  checkName('option', spec.name, spec.description);
  const base = { name: spec.name, description: spec.description, required: spec.required ?? false };
  switch (spec.type) {
    case 'string':
      return {
        ...base,
        type: OPTION_TYPE.string,
        ...(spec.choices ? { choices: spec.choices.map((c) => ({ name: c.name, value: String(c.value) })) } : {}),
        ...(spec.minLength !== undefined ? { min_length: spec.minLength } : {}),
        ...(spec.maxLength !== undefined ? { max_length: spec.maxLength } : {}),
      };
    case 'integer':
      return {
        ...base,
        type: OPTION_TYPE.integer,
        ...(spec.choices ? { choices: spec.choices.map((c) => ({ name: c.name, value: Number(c.value) })) } : {}),
        ...(spec.minValue !== undefined ? { min_value: spec.minValue } : {}),
        ...(spec.maxValue !== undefined ? { max_value: spec.maxValue } : {}),
      };
    case 'boolean':
      return { ...base, type: OPTION_TYPE.boolean };
    case 'user':
      return { ...base, type: OPTION_TYPE.user };
    case 'channel':
      return { ...base, type: OPTION_TYPE.channel };
  }
}

/** Discord rejects a required option after an optional one, so required options go first (order kept otherwise). */
function optionsJson(specs: readonly CommandOptionSpec[] = []): APIApplicationCommandBasicOption[] {
  const json = specs.map(optionJson);
  return [...json.filter((o) => o.required), ...json.filter((o) => !o.required)];
}

/** A CommandSpec as Discord's registration JSON. Throws on a spec Discord would reject. */
export function commandJson(spec: CommandSpec): RESTPostAPIChatInputApplicationCommandsJSONBody {
  checkName('command', spec.name, spec.description);
  if (spec.options?.length && spec.subcommands?.length) throw new Error(`command "${spec.name}" has both options and subcommands`);
  const options = spec.subcommands
    ? spec.subcommands.map((sub): APIApplicationCommandSubcommandOption => {
        checkName('subcommand', sub.name, sub.description);
        return { type: ApplicationCommandOptionType.Subcommand, name: sub.name, description: sub.description, options: optionsJson(sub.options) };
      })
    : optionsJson(spec.options);
  if (options.length > 25) throw new Error(`command "${spec.name}" has more than 25 options`);
  return {
    type: ApplicationCommandType.ChatInput,
    name: spec.name,
    description: spec.description,
    options,
    contexts: [InteractionContextType.Guild],
    default_member_permissions: spec.access === 'moderator' ? MODERATOR_DEFAULT_PERMISSIONS.toString() : null,
  };
}

/** The part of discord.js's REST client registration uses, so tests can pass a fake. */
export interface CommandRegistrar {
  put(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
}

/**
 * Replaces the guild's commands with these. Guild commands update instantly; global ones can take an hour.
 * Command names must be unique.
 */
export async function registerGuildCommands(opts: {
  token?: string;
  applicationId: string;
  guildId: string;
  commands: readonly CommandSpec[];
  /** Defaults to discord.js's REST client with the token. */
  rest?: CommandRegistrar;
}): Promise<void> {
  const names = new Set<string>();
  for (const c of opts.commands) {
    if (names.has(c.name)) throw new Error(`command "${c.name}" is defined twice`);
    names.add(c.name);
  }
  const body = opts.commands.map(commandJson);
  const rest = opts.rest ?? new REST().setToken(requireToken(opts.token));
  await rest.put(Routes.applicationGuildCommands(opts.applicationId, opts.guildId), { body });
}

function requireToken(token: string | undefined): string {
  if (!token) throw new Error('registerGuildCommands needs a token or a rest client');
  return token;
}
