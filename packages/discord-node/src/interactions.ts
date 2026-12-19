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
import {
  ApplicationCommandOptionType,
  MessageFlags,
  RESTJSONErrorCodes,
  Routes,
  type APIGuildMember,
  type ChatInputCommandInteraction,
  type Interaction,
} from 'discord.js';
import { modalJson } from './components.js';
import type { ExecutionResult, Executor } from './executor.js';
import { consoleErrorLogger, safeError, type ErrorLogger } from './log.js';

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

export interface CommandOptionLike {
  readonly name: string;
  readonly type: ApplicationCommandOptionType;
  readonly value?: string | number | boolean;
  readonly user?: { readonly id: string; readonly bot: boolean };
  readonly options?: readonly CommandOptionLike[];
}

export interface InteractionBaseLike {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string | null;
  readonly createdAt: Date;
  readonly member: GuildMemberLike;
  readonly guild: { readonly id: string; readonly ownerId: string };
  readonly client: { readonly user: { readonly id: string } };
}

export interface CommandInteractionLike extends InteractionBaseLike {
  readonly commandName: string;
  readonly options: { readonly data: readonly CommandOptionLike[] };
}

export interface ComponentInteractionLike extends InteractionBaseLike {
  readonly customId: string;
}

/**
 * Fresh facts for hierarchy checks. Each answer is undefined when it could not be confirmed; the adapter then marks
 * the member's facts incomplete, and handlers refuse.
 */
export interface MemberLookup {
  /** The member's roles as Discord holds them now, or not a member. */
  member(userId: string): Promise<{ readonly inGuild: false } | { readonly inGuild: true; readonly roleIds: readonly string[] } | undefined>;
  /**
   * Positions of these roles, all read from one snapshot of the guild's roles taken after any fetch (so the target's
   * and the bot's ranks always come from the same role list). A role still unknown is absent from the map.
   */
  rolePositions(roleIds: readonly string[]): Promise<ReadonlyMap<string, number>>;
}

/** MemberLookup over discord.js: the member from the REST API (not the cache), role positions from the guild. */
export function discordMemberLookup(interaction: ChatInputCommandInteraction<'cached'>): MemberLookup {
  const guild = interaction.guild;
  return {
    async member(userId) {
      try {
        const raw = (await interaction.client.rest.get(Routes.guildMember(guild.id, userId))) as APIGuildMember;
        return { inGuild: true, roleIds: raw.roles };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return { inGuild: false };
        return undefined;
      }
    },
    async rolePositions(roleIds) {
      // Fetch first (every role, when any is missing), then read all positions at once: no await in between.
      if (roleIds.some((id) => !guild.roles.cache.has(id))) await guild.roles.fetch().catch(() => undefined);
      const snapshot = guild.roles.cache;
      return new Map(roleIds.flatMap((id) => {
        const role = snapshot.get(id);
        return role ? [[id, role.position] as const] : [];
      }));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Normalization

/**
 * Every role ID the interaction carried, without @everyone (whose ID is the guild's). discord.js keeps the raw list
 * in GuildMember._roles; its roles.cache drops roles that are not in the guild's role cache.
 */
function roleIdsOf(member: GuildMemberLike, guildId: string): string[] {
  const raw = (member as unknown as { _roles?: unknown })._roles;
  const ids = Array.isArray(raw) && raw.every((id) => typeof id === 'string') ? (raw as string[]) : [...member.roles.cache.keys()];
  return [...new Set(ids)].filter((id) => id !== guildId);
}

function actorOf(interaction: InteractionBaseLike): ActorFacts {
  return {
    userId: interaction.member.id,
    roleIds: roleIdsOf(interaction.member, interaction.guildId),
    isGuildOwner: interaction.member.id === interaction.guild.ownerId,
  };
}

/** Facts for a target the adapter could not pin down: every hierarchy check refuses them. */
function unknownFacts(userId: string, roleIds: readonly string[], isBot: boolean): MemberFacts {
  return { userId, roleIds, highestRolePosition: Number.MAX_SAFE_INTEGER, isBot, inGuild: true, incomplete: true };
}

type Membership = Awaited<ReturnType<MemberLookup['member']>>;

/**
 * A chat-input interaction as a command.invoked event. Every member is read fresh first (each user option's target
 * and the bot), then every rank comes from one role snapshot. Anything still unknown fails closed: the target's
 * facts are incomplete with the highest possible position, and an unknown bot rank is 0.
 */
export async function toCommandInvoked(interaction: CommandInteractionLike, lookup: MemberLookup): Promise<CommandInvoked> {
  let subcommand: string | undefined;
  let data = interaction.options.data;
  const sub = data.find((o) => o.type === ApplicationCommandOptionType.Subcommand);
  if (sub) {
    subcommand = sub.name;
    data = sub.options ?? [];
  }
  const options: Record<string, CommandOptionValue> = {};
  const userOptions: CommandOptionLike[] = [];
  for (const option of data) {
    if (option.value === undefined) continue;
    options[option.name] = option.value;
    if (option.type === ApplicationCommandOptionType.User) userOptions.push(option);
  }

  const guildId = interaction.guildId;
  const read = (userId: string): Promise<Membership> => lookup.member(userId).catch(() => undefined);
  const [bot, ...targets] = await Promise.all([read(interaction.client.user.id), ...userOptions.map((o) => read(o.user?.id ?? String(o.value)))]);
  const rolesOf = (m: Membership): string[] => (m?.inGuild ? [...new Set(m.roleIds)].filter((id) => id !== guildId) : []);
  const allRoles = [...new Set([...rolesOf(bot), ...targets.flatMap(rolesOf)])];
  const positions = allRoles.length === 0 ? new Map<string, number>() : await lookup.rolePositions(allRoles).catch(() => new Map<string, number>());
  /** Highest position of these roles, or undefined if any is not in the snapshot. */
  const rank = (roleIds: readonly string[]): number | undefined => {
    const known = roleIds.map((id) => positions.get(id));
    return known.some((p) => p === undefined) ? undefined : Math.max(0, ...(known as number[]));
  };

  const members: Record<string, MemberFacts> = {};
  userOptions.forEach((option, i) => {
    const userId = option.user?.id ?? String(option.value);
    const isBot = option.user?.bot ?? false;
    const membership = targets[i];
    const roleIds = rolesOf(membership);
    const position = rank(roleIds);
    if (!membership || !option.user || (membership.inGuild && position === undefined)) {
      members[option.name] = unknownFacts(userId, roleIds, isBot);
    } else if (!membership.inGuild) {
      members[option.name] = { userId, roleIds: [], highestRolePosition: 0, isBot, inGuild: false };
    } else {
      members[option.name] = { userId, roleIds, highestRolePosition: position ?? Number.MAX_SAFE_INTEGER, isBot, inGuild: true };
    }
  });

  return {
    kind: 'command.invoked',
    interactionId: interaction.id,
    guildId,
    channelId: interaction.channelId ?? '',
    commandName: interaction.commandName,
    ...(subcommand !== undefined ? { subcommand } : {}),
    options,
    actor: actorOf(interaction),
    guildOwnerId: interaction.guild.ownerId,
    botUserId: interaction.client.user.id,
    // Unknown: 0, so every hierarchy check refuses rather than allows.
    botHighestRolePosition: bot?.inGuild ? (rank(rolesOf(bot)) ?? 0) : 0,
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
export const NOT_LOCKED_REPLY = 'Nothing changed: the bot has no lock on that channel to undo.';
export const LOCK_INCOMPLETE_REPLY =
  'The lock was not fully applied: the channel may be only partly locked. Run /lock again to finish it, or /unlock to undo it. If the kill switch is on, resume it with /killswitch first.';
export const UNLOCK_INCOMPLETE_REPLY =
  'The unlock was not fully applied: the channel may be only partly unlocked. Run /unlock again. If the kill switch is on, resume it with /killswitch first.';
export const UNKNOWN_LOCK_REPLY =
  'Nothing changed: an earlier lock on that channel did not record what it replaced. Change its permissions by hand.';
export const ERROR_REPLY = 'Something went wrong. Nothing was changed.';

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
    case 'not-locked':
      return detail.priorUnknown ? UNKNOWN_LOCK_REPLY : NOT_LOCKED_REPLY;
    case 'thread':
      return `Nothing changed: that is a thread or forum post, which has no permissions of its own. Run the command on its parent channel${detail.parentId ? ` <#${detail.parentId}>` : ''} instead.`;
    case 'conflict':
      if ('current' in detail) return `Nothing changed: the kill switch was changed meanwhile and is now ${detail.current}.`;
      return detail.status === null ? 'That report no longer exists.' : `Nothing changed: that report is already ${detail.status}.`;
    default:
      return NOT_APPLIED_REPLY;
  }
}

const CASE_KINDS: ReadonlySet<string> = new Set(['recordCase', 'escalateReport']);

function caseNumberIn(outcome: EffectOutcome): number | undefined {
  const detail = outcome.detail;
  return detail && 'caseNumber' in detail && typeof detail.caseNumber === 'number' ? detail.caseNumber : undefined;
}

/** A refusal: refused now, or a replay whose first run was refused (its stored result says why). */
function isRefusal(o: EffectOutcome): boolean {
  return o.status === 'refused' || (o.status === 'duplicate' && !o.alreadyApplied && o.detail !== undefined);
}

/** Did not happen: failed, skipped (other than by dry-run), or a replay of a run that failed or never finished. */
function notApplied(o: EffectOutcome, refusalExplains: boolean): boolean {
  if (o.status === 'failed') return true;
  if (o.status === 'skipped') return o.why !== 'dry-run' && !(refusalExplains && o.why === 'dependency-skipped');
  if (o.status === 'duplicate') return !o.alreadyApplied && o.detail === undefined;
  return false;
}

/**
 * The reply the member sees once the effects ran. The handler's text is used only when what it describes happened:
 * full-stop, a failure, a store refusal or a skipped dependent replaces it, a replay answers as its first run did,
 * and whenever a case was saved but something after it did not happen, the reply names the case. A DM
 * (notifyUser) never changes the reply.
 */
export function replyFor(reply: HandlerReply | undefined, result: ExecutionResult): { content: string; ephemeral: boolean; overridden: boolean } {
  const answer = outcomeReply(reply, result);
  const notes = result.outcomes.flatMap((o) => o.notes ?? []);
  return notes.length === 0 ? answer : { content: [answer.content, ...notes].join('\n'), ephemeral: true, overridden: true };
}

function outcomeReply(reply: HandlerReply | undefined, result: ExecutionResult): ReturnType<typeof replyFor> {
  const base = reply ?? { content: 'Done.', ephemeral: true };
  // The planner skips a key repeated within the batch; the original's outcome speaks for both.
  const ranKeys = new Set(
    result.outcomes.filter((o) => !(o.status === 'skipped' && o.why === 'duplicate')).map((o) => o.effect.idempotencyKey),
  );
  const isRepeat = (o: EffectOutcome): boolean =>
    o.status === 'skipped' &&
    o.why === 'duplicate' &&
    (ranKeys.has(o.effect.idempotencyKey) || ranKeys.has(DRY_RUN_KEY_PREFIX + o.effect.idempotencyKey));
  const outcomes = result.outcomes.filter((o) => o.effect.kind !== 'notifyUser' && !isRepeat(o));
  const saved = outcomes.filter((o) => CASE_KINDS.has(o.effect.kind) && (o.status === 'applied' || o.alreadyApplied)).map(caseNumberIn);
  const savedNote = saved.length > 0 ? `\nSaved as case ${saved.filter((n) => n !== undefined).map((n) => `#${n}`).join(', ')}.` : '';
  const replace = (content: string) => ({ content: savedNote && !content.includes('Saved as case') ? content + savedNote : content, ephemeral: true, overridden: true });

  if (outcomes.some((o) => o.why === 'full-stop')) return replace(FULL_STOP_REPLY);
  const refused = outcomes.find(isRefusal);
  if (refused) {
    const text = refusalReply(refused);
    if (text !== undefined) return replace(text);
  }
  // A channel lock can stop part-way, with no case and so nothing in the mod-log to check: say what to do instead.
  const lock = outcomes.find((o) => o.effect.kind === 'setChannelLock' && notApplied(o, false));
  if (lock?.effect.kind === 'setChannelLock') return replace(lock.effect.locked ? LOCK_INCOMPLETE_REPLY : UNLOCK_INCOMPLETE_REPLY);
  if (outcomes.some((o) => notApplied(o, refused !== undefined))) return replace(NOT_APPLIED_REPLY);
  const dryRun = result.outcomes.some((o) => o.why === 'dry-run' || o.effect.idempotencyKey.startsWith(DRY_RUN_KEY_PREFIX));
  const content = dryRun ? `${base.content}\n${DRY_RUN_NOTE}` : base.content;
  const unposted = outcomes.filter((o) => CASE_KINDS.has(o.effect.kind) && o.status === 'applied' && o.error !== undefined).map(caseNumberIn);
  if (unposted.length > 0) {
    const cases = unposted.filter((n) => n !== undefined).map((n) => `#${n}`).join(', ');
    return replace(`${content}\nSaved as case ${cases}, but the mod-log post failed: staff will not see it in the mod-log.`);
  }
  return { ...base, content, overridden: false };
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
  /** Receives sanitized errors only (see safeError). Defaults to the console. */
  readonly onError?: ErrorLogger;
  /** For tests. Defaults to discordMemberLookup. */
  readonly memberLookup?: (interaction: ChatInputCommandInteraction<'cached'>) => MemberLookup;
}

const NO_MENTIONS = { parse: [] as [] };
const PRIVATE = { flags: MessageFlags.Ephemeral as const, allowedMentions: NO_MENTIONS };

type Deferrable = {
  deferReply(options: { flags: MessageFlags.Ephemeral }): Promise<unknown>;
  editReply(options: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
  deleteReply(): Promise<unknown>;
  followUp(options: { content: string; flags?: MessageFlags.Ephemeral; allowedMentions: { parse: [] } }): Promise<unknown>;
};

/**
 * Routes slash commands, buttons and modal submits to the app's handlers, runs their effects through the executor
 * (origin 'manual') and answers. Pass it to client.on(Events.InteractionCreate, ...). It never throws: every failure,
 * including a failed reply, goes to onError sanitized.
 *
 * Every routed interaction is acknowledged privately before any reads, inside Discord's three seconds. The answer
 * replaces that private acknowledgement; a public success reply is posted as a follow-up only after the effects
 * succeeded, so failures and full-stop are never shown in public.
 */
export function createInteractionRouter<Config>(opts: InteractionRouterOptions<Config>): (interaction: Interaction) => Promise<void> {
  const onError = opts.onError ?? consoleErrorLogger;
  const lookupFor = opts.memberLookup ?? discordMemberLookup;
  const componentSpecs = new Map((opts.components ?? []).map((c) => [c.id, c]));

  const respond = async (interaction: Deferrable, label: string, work: () => Promise<HandlerResult>) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let result: HandlerResult;
    try {
      result = await work();
    } catch (error) {
      onError(safeError(`${label} handler`, error));
      await interaction.editReply({ content: ERROR_REPLY, allowedMentions: NO_MENTIONS });
      return;
    }
    const reply = result.reply ?? { content: 'Done.', ephemeral: true };
    let outcome: ReturnType<typeof replyFor> = { ...reply, overridden: false };
    if (result.effects.length > 0) {
      try {
        const executed = await opts.executor.execute(result.effects, 'manual');
        for (const o of executed.outcomes) if (o.error !== undefined) onError(safeError(`${label} effect ${o.effect.kind}`, o.error));
        outcome = replyFor(reply, executed);
      } catch (error) {
        onError(safeError(`${label} effects`, error));
        outcome = { content: NOT_APPLIED_REPLY, ephemeral: true, overridden: true };
      }
    }
    if (!outcome.overridden && !outcome.ephemeral) {
      await interaction.deleteReply();
      await interaction.followUp({ content: outcome.content, allowedMentions: NO_MENTIONS });
      return;
    }
    await interaction.editReply({ content: outcome.content, allowedMentions: NO_MENTIONS });
  };

  const route = async (interaction: Interaction): Promise<void> => {
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    if (!interaction.inCachedGuild() || interaction.guildId !== opts.guildId) {
      await interaction.reply({ content: 'This works only in the community server.', ...PRIVATE });
      return;
    }

    if (interaction.isChatInputCommand()) {
      const handler = opts.commandHandlers[interaction.commandName];
      if (!handler) {
        await interaction.reply({ content: 'Unknown command.', ...PRIVATE });
        return;
      }
      await respond(interaction, `/${interaction.commandName}`, async () =>
        handler(await toCommandInvoked(interaction, lookupFor(interaction)), opts.context),
      );
      return;
    }

    const parsed = parseComponentCustomId(interaction.customId);
    const spec = parsed ? componentSpecs.get(parsed.id) : undefined;
    if (!parsed || !spec) {
      await interaction.reply({ content: 'This button is no longer available.', ...PRIVATE });
      return;
    }

    if (interaction.isButton() && spec.kind === 'button' && spec.opensModal !== undefined) {
      const modal = componentSpecs.get(spec.opensModal);
      if (modal?.kind !== 'modal') {
        onError({ operation: `button ${spec.id} opens unknown modal`, name: 'ConfigError' });
        await interaction.reply({ content: 'This button is no longer available.', ...PRIVATE });
        return;
      }
      // A modal must be the first response, so this route has no defer. The modal carries the button's argument.
      await interaction.showModal(modalJson(modal, parsed.arg));
      return;
    }

    const handler = opts.componentHandlers?.[parsed.id];
    if (!handler) {
      await interaction.reply({ content: 'This button is no longer available.', ...PRIVATE });
      return;
    }
    const fields: Record<string, string> = {};
    if (interaction.isModalSubmit() && spec.kind === 'modal') {
      for (const field of spec.fields) {
        const value = interaction.fields.fields.get(field.id);
        if (value && 'value' in value && typeof value.value === 'string') fields[field.id] = value.value;
      }
    }
    await respond(interaction, `component ${parsed.id}`, async () => handler(toComponentInvoked(interaction, fields), opts.context));
  };

  return async (interaction) => {
    try {
      await route(interaction);
    } catch (error) {
      // A failed reply, defer or edit (expired token, network): logged without its request body or webhook URL.
      const label = interaction.isChatInputCommand() ? `/${interaction.commandName}` : 'interaction';
      onError(safeError(`${label} response`, error));
    }
  };
}
