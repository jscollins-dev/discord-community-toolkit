import {
  DRY_RUN_KEY_PREFIX,
  parseComponentCustomId,
  type ActorFacts,
  type CommandHandler,
  type CommandInvoked,
  type CommandOptionValue,
  type ComponentHandler,
  type ComponentInvoked,
  type ComponentSpec,
  type EffectOutcome,
  type HandlerReply,
  type HandlerResult,
  type InteractionContext,
  type MemberFacts,
} from '@dctk/core';
import { ApplicationCommandOptionType, MessageFlags, type Interaction } from 'discord.js';
import { modalJson } from './components.js';
import type { ExecutionResult, Executor } from './executor.js';
import { errorSummary } from './gateway-events.js';

// ---------------------------------------------------------------------------------------------------------------
// The parts of discord.js interactions the adapter reads. A cached-guild interaction satisfies these.

interface RolesLike {
  readonly cache: { keys(): Iterable<string> };
  readonly highest: { readonly position: number };
}

/** A guild member as discord.js gives it for a cached guild. */
export interface GuildMemberLike {
  readonly id: string;
  readonly roles: RolesLike;
}

/** A member resolved from a command option, where discord.js may only have the raw API data. */
type ResolvedMemberLike = GuildMemberLike | { readonly roles: readonly string[] };

export interface CommandOptionLike {
  readonly name: string;
  readonly type: ApplicationCommandOptionType;
  readonly value?: string | number | boolean;
  readonly user?: { readonly id: string; readonly bot: boolean };
  readonly member?: ResolvedMemberLike | null;
  readonly options?: readonly CommandOptionLike[];
}

export interface InteractionBaseLike {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string | null;
  readonly createdAt: Date;
  readonly member: GuildMemberLike;
  readonly guild: {
    readonly id: string;
    readonly ownerId: string;
    readonly roles: { readonly cache: { get(id: string): { readonly position: number } | undefined } };
    readonly members: { readonly me: GuildMemberLike | null };
  };
  readonly client: { readonly user: { readonly id: string } };
}

export interface CommandInteractionLike extends InteractionBaseLike {
  readonly commandName: string;
  readonly options: { readonly data: readonly CommandOptionLike[] };
}

export interface ComponentInteractionLike extends InteractionBaseLike {
  readonly customId: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Normalization

/** Role IDs without @everyone, whose ID is the guild's. */
function roleIdsOf(member: GuildMemberLike, guildId: string): string[] {
  return [...member.roles.cache.keys()].filter((id) => id !== guildId);
}

function actorOf(interaction: InteractionBaseLike): ActorFacts {
  return {
    userId: interaction.member.id,
    roleIds: roleIdsOf(interaction.member, interaction.guildId),
    isGuildOwner: interaction.member.id === interaction.guild.ownerId,
  };
}

function memberFacts(option: CommandOptionLike, guild: InteractionBaseLike['guild']): MemberFacts {
  const user = option.user;
  const userId = user?.id ?? String(option.value);
  const member = option.member ?? undefined;
  if (!member) return { userId, roleIds: [], highestRolePosition: 0, isBot: user?.bot ?? false, inGuild: false };
  if (Array.isArray(member.roles)) {
    // Raw API member: positions come from the guild's role cache.
    const roleIds = (member.roles as readonly string[]).filter((id) => id !== guild.id);
    const highest = Math.max(0, ...roleIds.map((id) => guild.roles.cache.get(id)?.position ?? 0));
    return { userId, roleIds, highestRolePosition: highest, isBot: user?.bot ?? false, inGuild: true };
  }
  const full = member as GuildMemberLike;
  return {
    userId,
    roleIds: roleIdsOf(full, guild.id),
    highestRolePosition: full.roles.highest.position,
    isBot: user?.bot ?? false,
    inGuild: true,
  };
}

/** A chat-input interaction as a command.invoked event, with member facts for every user option. */
export function toCommandInvoked(interaction: CommandInteractionLike): CommandInvoked {
  let subcommand: string | undefined;
  let data = interaction.options.data;
  const sub = data.find((o) => o.type === ApplicationCommandOptionType.Subcommand);
  if (sub) {
    subcommand = sub.name;
    data = sub.options ?? [];
  }
  const options: Record<string, CommandOptionValue> = {};
  const members: Record<string, MemberFacts> = {};
  for (const option of data) {
    if (option.value === undefined) continue;
    options[option.name] = option.value;
    if (option.type === ApplicationCommandOptionType.User) members[option.name] = memberFacts(option, interaction.guild);
  }
  return {
    kind: 'command.invoked',
    interactionId: interaction.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId ?? '',
    commandName: interaction.commandName,
    ...(subcommand !== undefined ? { subcommand } : {}),
    options,
    actor: actorOf(interaction),
    guildOwnerId: interaction.guild.ownerId,
    botUserId: interaction.client.user.id,
    // No cached bot member: 0, so every hierarchy check refuses rather than allows.
    botHighestRolePosition: interaction.guild.members.me?.roles.highest.position ?? 0,
    members,
    createdAt: interaction.createdAt,
  };
}

/** A button press or modal submit as a component.invoked event. */
export function toComponentInvoked(interaction: ComponentInteractionLike, fields: Readonly<Record<string, string>> = {}): ComponentInvoked {
  return {
    kind: 'component.invoked',
    interactionId: interaction.id,
    guildId: interaction.guildId,
    channelId: interaction.channelId ?? '',
    customId: interaction.customId,
    actor: actorOf(interaction),
    fields,
    createdAt: interaction.createdAt,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Replies from outcomes

export const FULL_STOP_REPLY = 'The bot is in full-stop: nothing was applied. A moderator can resume it with /killswitch.';
export const NOT_APPLIED_REPLY = 'This was not fully applied. Check the mod-log for what happened.';
export const DRY_RUN_NOTE = '[DRY RUN] Nothing was applied to members or channels.';
export const REPORT_COOLDOWN_REPLY = 'You filed a report a moment ago. Please wait a few minutes before filing another.';
export const REPORT_NOT_FILED_REPLY = 'Your report could not be filed.';

/** What to say when the store declined an effect. Undefined when the handler's own reply still holds. */
function refusalReply(outcome: EffectOutcome): string | undefined {
  const detail = outcome.detail;
  if (!detail || !('result' in detail)) return NOT_APPLIED_REPLY;
  switch (detail.result) {
    case 'folded':
      return undefined; // recorded on the open report: the reporter's acknowledgement is still true
    case 'cooldown':
      return REPORT_COOLDOWN_REPLY;
    case 'muted':
      return REPORT_NOT_FILED_REPLY;
    case 'conflict':
      if ('current' in detail) return `Nothing changed: the kill switch was changed meanwhile and is now ${detail.current}.`;
      return detail.status === null ? 'That report no longer exists.' : `Nothing changed: that report is already ${detail.status}.`;
    default:
      return NOT_APPLIED_REPLY;
  }
}

/**
 * The reply the member sees once the effects ran. The handler's text is used only when what it describes happened:
 * full-stop, a failure, a store refusal or a skipped dependent effect replaces it. A DM (notifyUser) never changes
 * the reply.
 */
export function replyFor(reply: HandlerReply | undefined, result: ExecutionResult): { content: string; ephemeral: boolean; overridden: boolean } {
  const base = reply ?? { content: 'Done.', ephemeral: true };
  const outcomes = result.outcomes.filter((o) => o.effect.kind !== 'notifyUser');
  const replace = (content: string) => ({ content, ephemeral: true, overridden: true });
  if (outcomes.some((o) => o.why === 'full-stop')) return replace(FULL_STOP_REPLY);
  const refused = outcomes.find((o) => o.status === 'refused');
  if (refused) {
    const text = refusalReply(refused);
    if (text !== undefined) return replace(text);
  }
  // A dependent skipped behind a refusal (already answered) or a replay (the first run answered) is not a failure.
  const explained = refused !== undefined || outcomes.some((o) => o.status === 'duplicate');
  const notApplied = outcomes.some(
    (o) =>
      o.status === 'failed' ||
      (o.status === 'skipped' && o.why !== 'dry-run' && !(explained && o.why === 'dependency-skipped')),
  );
  if (notApplied) return replace(NOT_APPLIED_REPLY);
  const dryRun = result.outcomes.some((o) => o.why === 'dry-run' || o.effect.idempotencyKey.startsWith(DRY_RUN_KEY_PREFIX));
  if (dryRun) return { ...base, content: `${base.content}\n${DRY_RUN_NOTE}`, overridden: false };
  return { ...base, overridden: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Router

export interface InteractionRouterOptions<Config> {
  /** Interactions from other guilds, and from DMs, get a refusal. */
  readonly guildId: string;
  readonly context: InteractionContext<Config>;
  readonly executor: Executor;
  /** By command name. The app composes these from the feature packages. */
  readonly commandHandlers: Readonly<Record<string, CommandHandler<Config>>>;
  /** Every button and modal the features use. */
  readonly components?: readonly ComponentSpec[];
  /** By component id (the part of the custom_id before the colon). */
  readonly componentHandlers?: Readonly<Record<string, ComponentHandler<Config>>>;
  /** Gets a short label and the error; never message content or member text. */
  readonly onError?: (label: string, error: unknown) => void;
}

type Responder = {
  readonly replied: boolean;
  readonly deferred: boolean;
  reply(options: { content: string; flags?: MessageFlags.Ephemeral; allowedMentions: { parse: [] } }): Promise<unknown>;
  deferReply(options: { flags?: MessageFlags.Ephemeral }): Promise<unknown>;
  editReply(options: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
  deleteReply(): Promise<unknown>;
  followUp(options: { content: string; flags: MessageFlags.Ephemeral; allowedMentions: { parse: [] } }): Promise<unknown>;
};

const NO_MENTIONS = { parse: [] as [] };
const ephemeralFlag = (ephemeral: boolean) => (ephemeral ? { flags: MessageFlags.Ephemeral as const } : {});

/**
 * Routes slash commands, buttons and modal submits to the app's handlers, runs their effects through the executor
 * (origin 'manual') and answers. Pass it to client.on(Events.InteractionCreate, ...).
 */
export function createInteractionRouter<Config>(opts: InteractionRouterOptions<Config>): (interaction: Interaction) => Promise<void> {
  const onError = opts.onError ?? ((label, error) => console.error(`${label} failed:`, errorSummary(error)));
  const componentSpecs = new Map((opts.components ?? []).map((c) => [c.id, c]));

  const respond = async (interaction: Responder, label: string, run: () => Promise<HandlerResult>) => {
    let result: HandlerResult;
    try {
      result = await run();
    } catch (error) {
      onError(label, error);
      await interaction.reply({ content: 'Something went wrong. Nothing was changed.', ...ephemeralFlag(true), allowedMentions: NO_MENTIONS });
      return;
    }
    const reply = result.reply ?? { content: 'Done.', ephemeral: true };
    if (result.effects.length === 0) {
      await interaction.reply({ content: reply.content, ...ephemeralFlag(reply.ephemeral), allowedMentions: NO_MENTIONS });
      return;
    }
    // Effects can take longer than Discord's three seconds, so defer.
    const ephemeral = reply.ephemeral;
    await interaction.deferReply(ephemeralFlag(ephemeral));
    let outcome: ReturnType<typeof replyFor>;
    try {
      const executed = await opts.executor.execute(result.effects, 'manual');
      for (const o of executed.outcomes) if (o.error !== undefined) onError(`${label} effect ${o.effect.kind}`, o.error);
      outcome = replyFor(reply, executed);
    } catch (error) {
      onError(`${label} effects`, error);
      outcome = { content: NOT_APPLIED_REPLY, ephemeral: true, overridden: true };
    }
    if (outcome.overridden && !ephemeral) {
      // Do not announce a failure in public: drop the public placeholder and tell the moderator privately.
      await interaction.deleteReply();
      await interaction.followUp({ content: outcome.content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }
    await interaction.editReply({ content: outcome.content, allowedMentions: NO_MENTIONS });
  };

  return async (interaction) => {
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    if (!interaction.inCachedGuild() || interaction.guildId !== opts.guildId) {
      await interaction.reply({ content: 'This works only in the community server.', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    if (interaction.isChatInputCommand()) {
      const handler = opts.commandHandlers[interaction.commandName];
      if (!handler) {
        await interaction.reply({ content: 'Unknown command.', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        return;
      }
      await respond(interaction, `/${interaction.commandName}`, async () =>
        handler(toCommandInvoked(interaction), opts.context),
      );
      return;
    }

    const parsed = parseComponentCustomId(interaction.customId);
    const spec = parsed ? componentSpecs.get(parsed.id) : undefined;
    if (!parsed || !spec) {
      await interaction.reply({ content: 'This button is no longer available.', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    if (interaction.isButton() && spec.kind === 'button' && spec.opensModal !== undefined) {
      const modal = componentSpecs.get(spec.opensModal);
      if (modal?.kind !== 'modal') {
        onError(`button ${spec.id}`, new Error(`opens unknown modal "${spec.opensModal}"`));
        await interaction.reply({ content: 'This button is no longer available.', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        return;
      }
      // The modal carries the button's argument, so its submit knows which report (or case) it is about.
      await interaction.showModal(modalJson(modal, parsed.arg));
      return;
    }

    const handler = opts.componentHandlers?.[parsed.id];
    if (!handler) {
      await interaction.reply({ content: 'This button is no longer available.', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }
    const fields: Record<string, string> = {};
    if (interaction.isModalSubmit() && spec.kind === 'modal') {
      for (const field of spec.fields) {
        const value = interaction.fields.fields.get(field.id);
        if (value && 'value' in value && typeof value.value === 'string') fields[field.id] = value.value;
      }
    }
    await respond(interaction, `component ${parsed.id}`, async () =>
      handler(toComponentInvoked(interaction, fields), opts.context),
    );
  };
}
