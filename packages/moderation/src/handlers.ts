import {
  killSwitchOf,
  type CaseFields,
  type CaseMetadata,
  type CaseRecord,
  type CaseType,
  type CommandHandler,
  type CommandInvoked,
  type Effect,
  type EffectOf,
  type HandlerResult,
  type InteractionContext,
  type KillSwitchState,
  type Snowflake,
} from '@dctk/core';
import { MAX_REASON_LENGTH } from './commands.js';
import type { ModerationConfig } from './config.js';
import { formatDuration, parseDuration } from './duration.js';
import { hierarchyRefusal, isModerator, NOT_A_MODERATOR } from './guard.js';
import { channel, describeCase, quiet, user } from './text.js';

type Ctx = InteractionContext<ModerationConfig>;

export const CHANNEL_CONTROLS_OFF = 'Slowmode and channel lock aren’t enabled on this server.';
export const REASON_REQUIRED = 'A reason is required.';

const SNOWFLAKE = /^\d{17,20}$/;
const CASES_LISTED = 10;
/** Fetched to tell how many are not shown. */
const CASES_FETCHED = 50;
const LIST_REASON_LENGTH = 100;
/** Under Discord's 2000-character message limit, with room for the "more" line. */
const LIST_BUDGET = 1_900;

const answer = (content: string, effects: readonly Effect[] = []): HandlerResult => ({ effects, reply: { content, ephemeral: true } });

function stringOption(event: CommandInvoked, name: string): string | undefined {
  const value = event.options[name];
  return typeof value === 'string' ? value : undefined;
}

function integerOption(event: CommandInvoked, name: string): number | undefined {
  const value = event.options[name];
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function reasonOf(event: CommandInvoked): string | undefined {
  const reason = stringOption(event, 'reason')?.trim();
  return reason ? reason.slice(0, MAX_REASON_LENGTH) : undefined;
}

/** Keys derive from the interaction ID, so a retried interaction yields the same keys and the executor dedupes. */
const keyOf = (event: CommandInvoked, part: string) => `${event.interactionId}:${part}`;

/**
 * The success reply, or in dry-run what would happen. The dispatcher replaces it when the effects did not apply
 * (refused, failed, full-stop) and adds its own dry-run note, so this never claims more than the handler knows.
 */
function done(ctx: Ctx, applied: string, wouldBe: string): string {
  return ctx.config.safety?.dryRun ? `Dry run: ${wouldBe}.` : applied;
}

interface CaseInput {
  readonly type: CaseType;
  readonly reason: string;
  readonly targetUserId?: Snowflake;
  readonly channelId?: Snowflake;
  readonly expiresAt?: Date;
  readonly metadata?: CaseMetadata;
  readonly summary: string;
  readonly dmKey?: string;
  /** The action this case records: no case unless it was applied. */
  readonly dependsOn?: string;
}

function recordCase(event: CommandInvoked, ctx: Ctx, input: CaseInput): EffectOf<'recordCase'> {
  const fields: CaseFields = {
    guildId: event.guildId,
    type: input.type,
    targetUserId: input.targetUserId ?? null,
    actorId: event.actor.userId,
    ruleId: null,
    channelId: input.channelId ?? null,
    messageLink: null,
    expiresAt: input.expiresAt ?? null,
    metadata: input.metadata ?? {},
  };
  return {
    kind: 'recordCase',
    idempotencyKey: keyOf(event, 'case'),
    ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
    reason: input.reason,
    case: fields,
    modLog: { channelId: ctx.config.channels.modLog, summary: `${input.summary} · by <@${event.actor.userId}> · Reason: ${quiet(input.reason)}` },
    ...(input.dmKey ? { dmKey: input.dmKey } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Member actions: warn, timeout, untimeout, kick, ban

interface MemberAction {
  readonly type: 'warn' | 'timeout' | 'untimeout' | 'kick' | 'ban';
  /** Kick, timeout and untimeout need the member in the server; a ban can be made ahead of a join. */
  readonly needsMember: boolean;
  readonly label: string;
  /**
   * When the DM goes. after: only once the action applied, so it can say it happened. before: kick and ban, since
   * Discord stops delivering DMs once the member is gone; worded as pending, because the action may still fail.
   */
  readonly dmTiming: 'before' | 'after';
  readonly dmText: string;
  readonly effect?: (base: { idempotencyKey: string; reason: string; guildId: Snowflake; userId: Snowflake }) => Effect;
  readonly expiresAt?: Date;
  readonly metadata?: CaseMetadata;
  readonly applied: string;
  readonly wouldBe: string;
}

function memberAction(event: CommandInvoked, ctx: Ctx, reason: string, describe: (target: Snowflake) => MemberAction): HandlerResult {
  const target = event.members['user'];
  if (!target) return answer('I couldn’t find that user.');
  const action = describe(target.userId);
  if (action.needsMember && !target.inGuild) return answer('That user isn’t in this server.');
  const refusal = hierarchyRefusal(event, target, ctx.config.roles.moderators);
  if (refusal) return answer(refusal);

  const sendDm = ctx.config.modules.moderation.dm;
  const dmKey = keyOf(event, 'dm');
  const actionKey = action.effect ? keyOf(event, action.type) : undefined;
  const caseKey = keyOf(event, 'case');
  const dm = (dependsOn?: string): Effect => ({
    kind: 'notifyUser',
    idempotencyKey: dmKey,
    ...(dependsOn ? { dependsOn } : {}),
    reason,
    guildId: event.guildId,
    userId: target.userId,
    text: `${action.dmText}\nReason: ${quiet(reason)}`,
  });
  // A warn has no Discord action: the case is the action, so its DM comes after the case and depends on it. The
  // case still names the DM (dmKey); the executor writes the DM's outcome onto the case once the DM has run.

  const effects: Effect[] = [];
  if (sendDm && action.dmTiming === 'before') effects.push(dm());
  if (action.effect && actionKey) {
    effects.push(action.effect({ idempotencyKey: actionKey, reason, guildId: event.guildId, userId: target.userId }));
  }
  if (sendDm && action.dmTiming === 'after' && actionKey) effects.push(dm(actionKey));
  effects.push(
    recordCase(event, ctx, {
      type: action.type,
      reason,
      targetUserId: target.userId,
      ...(action.expiresAt ? { expiresAt: action.expiresAt } : {}),
      metadata: { ...action.metadata, ...(sendDm ? {} : { dm: 'skipped' }) },
      summary: `${action.label} ${user(target.userId)}`,
      ...(sendDm ? { dmKey } : {}),
      ...(actionKey ? { dependsOn: actionKey } : {}),
    }),
  );
  if (sendDm && !actionKey) effects.push(dm(caseKey));
  return answer(done(ctx, action.applied, action.wouldBe), effects);
}

const warn: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  return memberAction(event, ctx, reason, (id) => ({
    type: 'warn',
    needsMember: true,
    label: 'Warn',
    dmTiming: 'after',
    dmText: 'You have received a warning from the server moderators.',
    applied: `Warned <@${id}>.`,
    wouldBe: `<@${id}> would be warned`,
  }));
};

const timeout: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  const durationMs = parseDuration(stringOption(event, 'duration') ?? '');
  if (durationMs === undefined) return answer('Give a duration between 1m and 28d, such as 10m, 2h or 1d.');
  const length = formatDuration(durationMs);
  return memberAction(event, ctx, reason, (id) => ({
    type: 'timeout',
    needsMember: true,
    label: `Timeout (${length})`,
    dmTiming: 'after',
    dmText: `You have been timed out by the server moderators for ${length}.`,
    effect: (base) => ({ kind: 'timeoutMember', ...base, durationMs }),
    // From the interaction's time, not the clock, so a retry produces the same case.
    expiresAt: new Date(event.createdAt.getTime() + durationMs),
    metadata: { durationMs },
    applied: `Timed out <@${id}> for ${length}.`,
    wouldBe: `<@${id}> would be timed out for ${length}`,
  }));
};

const untimeout: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  return memberAction(event, ctx, reason, (id) => ({
    type: 'untimeout',
    needsMember: true,
    label: 'Untimeout',
    dmTiming: 'after',
    dmText: 'Your timeout has been lifted by the server moderators.',
    effect: (base) => ({ kind: 'untimeoutMember', ...base }),
    applied: `Lifted the timeout for <@${id}>.`,
    wouldBe: `the timeout for <@${id}> would be lifted`,
  }));
};

const kick: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  return memberAction(event, ctx, reason, (id) => ({
    type: 'kick',
    needsMember: true,
    label: 'Kick',
    dmTiming: 'before',
    dmText: 'You are being removed from the server by the moderators.',
    effect: (base) => ({ kind: 'kickMember', ...base }),
    applied: `Kicked <@${id}>.`,
    wouldBe: `<@${id}> would be kicked`,
  }));
};

const ban: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  const days = integerOption(event, 'delete_message_days') ?? 0;
  if (days < 0 || days > 7) return answer('delete_message_days must be between 0 and 7.');
  return memberAction(event, ctx, reason, (id) => ({
    type: 'ban',
    needsMember: false,
    label: 'Ban',
    dmTiming: 'before',
    dmText: 'You are being banned from the server by the moderators.',
    effect: (base) => ({ kind: 'banMember', ...base, deleteMessageSeconds: days * 86_400 }),
    metadata: { deleteMessageDays: days },
    applied: `Banned <@${id}>.`,
    wouldBe: `<@${id}> would be banned`,
  }));
};

const unban: CommandHandler<ModerationConfig> = (event, ctx) => {
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  const userId = stringOption(event, 'user_id')?.trim() ?? '';
  if (!SNOWFLAKE.test(userId)) return answer('That isn’t a Discord user ID.');
  const unbanKey = keyOf(event, 'unban');
  const dmKey = keyOf(event, 'dm');
  const sendDm = ctx.config.modules.moderation.dm;
  const effects: Effect[] = [
    { kind: 'unbanMember', idempotencyKey: unbanKey, reason, guildId: event.guildId, userId },
    // Best-effort, after the unban applied. A user who shares no server with the bot usually cannot be reached;
    // the case then records dm: failed.
    ...(sendDm
      ? [
          {
            kind: 'notifyUser',
            idempotencyKey: dmKey,
            dependsOn: unbanKey,
            reason,
            guildId: event.guildId,
            userId,
            text: `Your ban from the server has been lifted by the moderators.\nReason: ${quiet(reason)}`,
          } satisfies Effect,
        ]
      : []),
    recordCase(event, ctx, {
      type: 'unban',
      reason,
      targetUserId: userId,
      dependsOn: unbanKey,
      ...(sendDm ? { dmKey } : { metadata: { dm: 'skipped' } }),
      summary: `Unban ${user(userId)}`,
    }),
  ];
  return answer(done(ctx, `Unbanned <@${userId}>.`, `<@${userId}> would be unbanned`), effects);
};

// ---------------------------------------------------------------------------------------------------------------
// Channel actions: slowmode, lock, unlock (behind modules.moderation.channelControls)

function channelAction(
  event: CommandInvoked,
  ctx: Ctx,
  build: (channelId: Snowflake, reason: string) => { effect: Effect; type: CaseType; label: string; metadata?: CaseMetadata; applied: string; wouldBe: string } | string,
): HandlerResult {
  if (!ctx.config.modules.moderation.channelControls) return answer(CHANNEL_CONTROLS_OFF);
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  const channelId = stringOption(event, 'channel');
  if (!channelId) return answer('I couldn’t find that channel.');
  const action = build(channelId, reason);
  if (typeof action === 'string') return answer(action);
  const kase = recordCase(event, ctx, {
    type: action.type,
    reason,
    channelId,
    dependsOn: action.effect.idempotencyKey,
    ...(action.metadata ? { metadata: action.metadata } : {}),
    summary: `${action.label} ${channel(channelId)}`,
  });
  return answer(done(ctx, action.applied, action.wouldBe), [action.effect, kase]);
}

const slowmode: CommandHandler<ModerationConfig> = (event, ctx) =>
  channelAction(event, ctx, (channelId, reason) => {
    const seconds = integerOption(event, 'seconds');
    if (seconds === undefined || seconds < 0 || seconds > 21_600) return 'Slowmode must be between 0 and 21600 seconds.';
    const label = seconds === 0 ? 'Slowmode off' : `Slowmode ${seconds}s`;
    return {
      type: 'slowmode',
      label,
      effect: { kind: 'setSlowmode', idempotencyKey: keyOf(event, 'slowmode'), reason, guildId: event.guildId, channelId, seconds },
      metadata: { seconds },
      applied: `${label} in ${channel(channelId)}.`,
      wouldBe: seconds === 0 ? `slowmode would be turned off in ${channel(channelId)}` : `slowmode would be set to ${seconds}s in ${channel(channelId)}`,
    };
  });

const lockHandler =
  (locked: boolean): CommandHandler<ModerationConfig> =>
  (event, ctx) =>
    channelAction(event, ctx, (channelId, reason) => ({
      type: locked ? 'lock' : 'unlock',
      label: locked ? 'Lock' : 'Unlock',
      effect: { kind: 'setChannelLock', idempotencyKey: keyOf(event, locked ? 'lock' : 'unlock'), reason, guildId: event.guildId, channelId, locked, exemptRoleIds: [...ctx.config.roles.moderators, ...(ctx.config.roles.lockExempt ?? [])] },
      applied: `${locked ? 'Locked' : 'Unlocked'} ${channel(channelId)}.`,
      wouldBe: `${channel(channelId)} would be ${locked ? 'locked' : 'unlocked'}`,
    }));

// ---------------------------------------------------------------------------------------------------------------
// Cases and notes

const caseLookup: CommandHandler<ModerationConfig> = async (event, ctx) => {
  const number = integerOption(event, 'number');
  if (number === undefined || number < 1) return answer('Give a case number.');
  const found = await ctx.read.getCase(event.guildId, number);
  return answer(found ? describeCase(found) : `There is no case #${number}.`);
};

const caseList: CommandHandler<ModerationConfig> = async (event, ctx) => {
  const userId = stringOption(event, 'user');
  if (!userId) return answer('I couldn’t find that user.');
  const cases = await ctx.read.listCases(event.guildId, userId, CASES_FETCHED);
  if (cases.length === 0) return answer(`<@${userId}> has no cases.`);
  return answer(listCases(userId, cases));
};

/**
 * At most CASES_LISTED cases, each with its reason cut short, and never over Discord's 2000-character limit. The
 * rest are counted; /case shows any one in full.
 */
export function listCases(userId: Snowflake, cases: readonly CaseRecord[]): string {
  const header = `Latest cases for ${user(userId)} (newest first; /case <number> shows one in full):`;
  const blocks: string[] = [];
  let length = header.length;
  for (const c of cases.slice(0, CASES_LISTED)) {
    const block = describeCase({ ...c, reason: shorten(c.reason, LIST_REASON_LENGTH) });
    if (length + block.length + 2 > LIST_BUDGET) break;
    blocks.push(block);
    length += block.length + 2;
  }
  const rest = cases.length - blocks.length;
  const more = rest <= 0 ? '' : `\n\n…and ${cases.length >= CASES_FETCHED ? `${rest} or more` : rest} more.`;
  return `${header}\n\n${blocks.join('\n\n')}${more}`;
}

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const note: CommandHandler<ModerationConfig> = async (event, ctx) => {
  const caseNumber = integerOption(event, 'case');
  const text = stringOption(event, 'text')?.trim();
  if (caseNumber === undefined || caseNumber < 1) return answer('Give a case number.');
  if (!text) return answer('The note can’t be empty.');
  if (!(await ctx.read.getCase(event.guildId, caseNumber))) return answer(`There is no case #${caseNumber}.`);
  const effects: Effect[] = [
    { kind: 'addCaseNote', idempotencyKey: keyOf(event, 'note'), reason: text, guildId: event.guildId, caseNumber, authorId: event.actor.userId },
    {
      kind: 'sendModLog',
      idempotencyKey: keyOf(event, 'note-log'),
      dependsOn: keyOf(event, 'note'),
      reason: text,
      guildId: event.guildId,
      channelId: ctx.config.channels.modLog,
      text: `Note on case #${caseNumber} by <@${event.actor.userId}>: ${quiet(text)}`,
    },
  ];
  return answer(`Added a note to case #${caseNumber}.`, effects);
};

// ---------------------------------------------------------------------------------------------------------------
// Kill switch

const KILL_SWITCH_TARGET: Readonly<Record<string, KillSwitchState>> = {
  'pause-automation': 'pause-automation',
  'full-stop': 'full-stop',
  resume: 'normal',
};

const DESCRIBE_STATE: Readonly<Record<KillSwitchState, string>> = {
  normal: 'normal: everything runs',
  'pause-automation': 'pause-automation: automod is paused; manual moderation works',
  'full-stop': 'full-stop: the bot takes no actions except kill-switch changes',
};

const killSwitch: CommandHandler<ModerationConfig> = async (event, ctx) => {
  const configured = ctx.config.safety?.killSwitch ?? 'normal';
  const current = await killSwitchOf(ctx.read, event.guildId, configured);
  if (event.subcommand === 'status' || event.subcommand === undefined) return answer(`Kill switch: ${DESCRIBE_STATE[current]}.`);
  const state = KILL_SWITCH_TARGET[event.subcommand];
  if (!state) return answer('Unknown kill-switch option.');
  const reason = reasonOf(event);
  if (!reason) return answer(REASON_REQUIRED);
  if (state === current) return answer(`The kill switch is already ${state}.`);
  const effects: Effect[] = [
    // Applied only if the state is still `current` when the store writes it; a racing change makes this a conflict.
    {
      kind: 'setKillSwitch',
      idempotencyKey: keyOf(event, 'killswitch'),
      reason,
      guildId: event.guildId,
      from: current,
      state,
      configured,
      actorId: event.actor.userId,
    },
    // Depends on the change, so the planner treats it as that change's case (it passes dry-run, and full-stop on resume).
    recordCase(event, ctx, {
      type: 'killswitch',
      reason,
      metadata: { from: current, to: state },
      summary: `Kill switch ${current} → ${state}`,
      dependsOn: keyOf(event, 'killswitch'),
    }),
  ];
  return answer(`Kill switch set to ${DESCRIBE_STATE[state]}.`, effects);
};

// ---------------------------------------------------------------------------------------------------------------

/** Every moderation command, checked for a moderator role before anything else. */
const unguarded: Readonly<Record<string, CommandHandler<ModerationConfig>>> = {
  warn,
  timeout,
  untimeout,
  kick,
  ban,
  unban,
  slowmode,
  lock: lockHandler(true),
  unlock: lockHandler(false),
  case: caseLookup,
  cases: caseList,
  note,
  killswitch: killSwitch,
};

const guarded =
  (handler: CommandHandler<ModerationConfig>): CommandHandler<ModerationConfig> =>
  (event, ctx) =>
    isModerator(event.actor, ctx.config.roles.moderators) ? handler(event, ctx) : answer(NOT_A_MODERATOR);

/** Handlers by command name. Each refuses members without a configured moderator role. */
export const moderationHandlers: Readonly<Record<string, CommandHandler<ModerationConfig>>> = Object.freeze(
  Object.fromEntries(Object.entries(unguarded).map(([name, handler]) => [name, guarded(handler)])),
);

/** Routes a moderation command to its handler. */
export const handleModerationCommand: CommandHandler<ModerationConfig> = (event, ctx) => {
  const handler = Object.hasOwn(moderationHandlers, event.commandName) ? moderationHandlers[event.commandName] : undefined;
  return handler ? handler(event, ctx) : answer('Unknown command.');
};
