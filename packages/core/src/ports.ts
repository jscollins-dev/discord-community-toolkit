import type { MessageButton } from './commands.js';
import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import type {
  BoostPeriod,
  BoostPeriodEnd,
  BoostPeriodReopen,
  BoostPeriodResult,
  BoostPeriodStart,
  CaseRecord,
  CaseType,
  DmStatus,
  EscalationCase,
  KillSwitchChange,
  KillSwitchResult,
  KillSwitchState,
  NewCase,
  NewCaseNote,
  NewReport,
  ReportIntakePolicy,
  ReportIntakeResult,
  ReportRecord,
  ReportStatus,
  RecordResult,
  ReportTransition,
  TransitionResult,
} from './records.js';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** The permissions a channel lock changes. */
export const CHANNEL_LOCK_PERMISSIONS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'] as const;
export type ChannelLockPermission = (typeof CHANNEL_LOCK_PERMISSIONS)[number];
/** What one channel overwrite holds for each lock permission. */
export type ChannelLockState = Readonly<Record<ChannelLockPermission, 'allow' | 'deny' | 'inherit'>>;

/** One channel overwrite a lock changes: who it is for, what the lock sets, and what it held before. */
export interface ChannelLockEntry {
  /** A role ID (the guild ID is @everyone) or a member ID. */
  readonly id: Snowflake;
  readonly type: 'role' | 'member';
  /** 'allow' for the bot and the roles that keep posting, 'deny' for everyone else. */
  readonly lockTo: 'allow' | 'deny';
  /** false when the channel had no such overwrite, so an unlock removes it again. */
  readonly existed: boolean;
  readonly before: ChannelLockState;
  /** On @everyone: the channel's permissions matched its category's when it was first locked. */
  readonly synced?: boolean;
  /** On @everyone: an earlier lock recorded nothing usable, so `before` may be that lock's own deny. */
  readonly priorUnknown?: boolean;
  /**
   * Set on the only entry of what is saved after unlocking a lock that only its cases described: not an open lock,
   * and lock cases numbered up to this are not to be replayed.
   */
  readonly closedThroughCase?: number;
}

/** An entry as planned: `set` is what the lock writes now. It is not stored. */
export interface ChannelLockStep extends ChannelLockEntry {
  readonly set: Partial<ChannelLockState>;
}

/** A message the bot posts in a staff channel: text and, optionally, buttons. Mentions never ping. */
export interface BotMessage {
  readonly content: string;
  readonly buttons?: readonly MessageButton[];
}

/**
 * The Discord actions the executor may take. Implemented by an adapter, such as discord-node. Every member and
 * channel action carries the reason into Discord's audit log. A method throws when Discord refuses.
 */
export interface DiscordPort {
  deleteMessage(input: { guildId: Snowflake; channelId: Snowflake; messageId: Snowflake; reason: string }): Promise<void>;
  timeoutMember(input: { guildId: Snowflake; userId: Snowflake; durationMs: number; reason: string }): Promise<void>;
  untimeoutMember(input: { guildId: Snowflake; userId: Snowflake; reason: string }): Promise<void>;
  kickMember(input: { guildId: Snowflake; userId: Snowflake; reason: string }): Promise<void>;
  banMember(input: { guildId: Snowflake; userId: Snowflake; deleteMessageSeconds: number; reason: string }): Promise<void>;
  unbanMember(input: { guildId: Snowflake; userId: Snowflake; reason: string }): Promise<void>;
  /** 0 turns slowmode off. */
  setSlowmode(input: { guildId: Snowflake; channelId: Snowflake; seconds: number; reason: string }): Promise<void>;
  /**
   * Whether the channel is a thread (a forum post included), which has no overwrites of its own; otherwise whether
   * its overwrites match its category's (`synced` is left out when it has no category).
   */
  describeChannel(input: { guildId: Snowflake; channelId: Snowflake }): Promise<{ thread: true; parentId?: Snowflake } | { thread: false; synced?: boolean }>;
  /**
   * Reads the channel and returns every overwrite a lock has to set now, with what each holds: first the bot's own
   * member overwrite (all 'allow'), then each exempt role that exists, then @everyone and every other role or
   * non-exempt member overwrite that allows a lock permission (all 'deny'). An exempt role is allowed only what its
   * own or @everyone's server permissions hold and its overwrite does not deny; one with nothing to allow is left
   * out. Writes nothing.
   */
  planChannelLock(input: { guildId: Snowflake; channelId: Snowflake; exemptRoleIds: readonly Snowflake[] }): Promise<readonly ChannelLockStep[]>;
  /**
   * Sets the named lock permissions of one overwrite and keeps its other permissions. Writes nothing when the
   * overwrite already holds them, or when the role or member is gone. `beforeWrite` runs directly before a write,
   * with no await in between; if it throws, nothing is written. With `restore` (an unlock) it also does nothing when the overwrite was removed since the
   * lock, and removes one the lock created (`existed` false) if nothing else is set on it.
   */
  setChannelOverwrite(
    input: { guildId: Snowflake; channelId: Snowflake; reason: string; id: Snowflake; type: 'role' | 'member'; permissions: Partial<ChannelLockState>; beforeWrite: () => Promise<void> } & (
      | { restore: false }
      | { restore: true; existed: boolean }
    ),
  ): Promise<void>;
  /**
   * A direct message about something in this guild. The adapter names the guild in it, since handlers do not know
   * its name. Throws when the member does not accept DMs from the bot.
   */
  sendDirectMessage(input: { guildId: Snowflake; userId: Snowflake; content: string }): Promise<void>;
  /** Posts to a channel and returns the new message's ID. */
  sendMessage(input: { channelId: Snowflake } & BotMessage): Promise<{ messageId: Snowflake }>;
  /** Replaces a bot message's text and buttons. */
  editMessage(input: { channelId: Snowflake; messageId: Snowflake } & BotMessage): Promise<void>;
}

/**
 * How a claimed key ended. A key claimed and never completed means the process stopped between claim and apply:
 * the effect is logged, not retried (external effects are at-most-once).
 */
export type ClaimOutcome = 'applied' | 'failed';

/**
 * claimed: this call owns the key and must apply the effect, then complete it.
 * Otherwise the key was claimed before, and `outcome` says how that went ('claimed' = never completed). A replay
 * never applies the effect again, but a previous 'applied' still satisfies effects that depend on it, so a case
 * lost after its ban succeeded is recorded on replay.
 */
export interface UnfinishedClaim {
  readonly key: string;
  readonly kind: EffectKind;
  readonly claimedAt: Date;
}

export type ClaimResult = { readonly claimed: true } | { readonly claimed: false; readonly outcome: ClaimOutcome | 'claimed' };

/**
 * Persistence the toolkit needs. Implemented by the app (Postgres via Drizzle in production).
 *
 * Idempotency keys are unique across the whole store, not per guild. Every write below takes the effect's key and
 * claims it in the same transaction as the write, so a replay writes nothing and returns undefined (or false).
 * External effects and staff posts use claimEffect before they are applied and completeEffect after.
 */
export interface Store {
  /** Claims a key atomically (insert if absent). */
  claimEffect(key: string, kind: EffectKind): Promise<ClaimResult>;
  completeEffect(key: string, outcome: ClaimOutcome): Promise<void>;
  /**
   * Claims still at 'claimed' that were made before `olderThan`: the process stopped, or could not record the
   * outcome, after claiming. Their action may or may not have happened, so they are never retried automatically;
   * the app logs them for a moderator to reconcile (for example, a ban whose case is missing).
   * SQL: select idempotency_key, kind, applied_at from applied_effects where outcome = 'claimed' and applied_at < $1.
   */
  listUnfinishedClaims(olderThan: Date): Promise<readonly UnfinishedClaim[]>;

  /**
   * Allocates the next case number for the guild and stores the case. Numbers are gap-free per guild under
   * concurrency. undefined when the key was claimed before.
   */
  createCase(key: string, input: NewCase): Promise<{ caseNumber: number } | undefined>;
  /** Throws if the case does not exist. false when the key was claimed before. */
  addCaseNote(key: string, input: NewCaseNote): Promise<boolean>;
  getCase(guildId: Snowflake, caseNumber: number): Promise<CaseRecord | undefined>;
  /** Newest first. */
  listCases(guildId: Snowflake, targetUserId: Snowflake, limit: number): Promise<readonly CaseRecord[]>;
  /**
   * Sets metadata.dm on a case that was recorded before its DM was sent (a warn: case first, then the DM that tells
   * the member its number). Executor use. SQL:
   *   UPDATE mod_cases SET metadata = jsonb_set(metadata, '{dm}', to_jsonb($3::text)) WHERE guild_id = $1 AND case_number = $2
   */
  setCaseDm(guildId: Snowflake, caseNumber: number, dm: DmStatus): Promise<void>;
  /**
   * What the record write that claimed this key decided (createCase, addCaseNote, submitReport, transitionReport,
   * escalateReport, setReportIntakeMuted, setKillSwitch). undefined when no record write claimed it. Lets a replay
   * act on the original result: an applied record satisfies its dependents, a refused one keeps them blocked.
   * SQL: applied_effects.result (jsonb, nullable), set by the record write in the same transaction as its claim
   * row and the record itself; read with SELECT result FROM applied_effects WHERE idempotency_key = $1. NULL (no
   * record write claimed the key, or a v0.1.0 row) reads as undefined.
   */
  recordResult(key: string): Promise<RecordResult | undefined>;
  /**
   * The case created under this key (by recordCase or escalateReport). SQL: SELECT ... FROM mod_cases WHERE
   * idempotency_key = $1.
   */
  caseByKey(key: string): Promise<CaseRecord | undefined>;
  /**
   * The newest case of one of these types on this channel, such as the last lock or unlock; with `beforeCaseNumber`,
   * the newest one numbered below it. Executor use.
   */
  latestChannelCase(guildId: Snowflake, channelId: Snowflake, types: readonly CaseType[], beforeCaseNumber?: number): Promise<CaseRecord | undefined>;

  /**
   * What the channel's open lock changed, as saved by saveChannelLock; undefined when none is saved. Executor use.
   * SQL: SELECT overwrites FROM channel_locks WHERE guild_id = $1 AND channel_id = $2
   */
  getChannelLock(guildId: Snowflake, channelId: Snowflake): Promise<readonly ChannelLockEntry[] | undefined>;
  /**
   * Saves (inserts or replaces) the channel's lock. The executor calls it before the first Discord write, so a
   * restart or a partly applied lock can still be undone. Executor use.
   */
  saveChannelLock(guildId: Snowflake, channelId: Snowflake, entries: readonly ChannelLockEntry[]): Promise<void>;
  /** Forgets the channel's lock, after everything it changed was put back. Executor use. */
  deleteChannelLock(guildId: Snowflake, channelId: Snowflake): Promise<void>;

  /**
   * Files a report, rechecking intake inside the same transaction: muted, then the reporter's cooldown (duplicates
   * count), then an open or claimed report on the same member within the duplicate window (fold into it and add one
   * to its count). The intake identity is (guildId, reportId), recorded in the same transaction whatever the result:
   * a second submission of the same report under any key writes nothing. undefined when the key or the identity
   * was claimed before.
   */
  submitReport(key: string, input: NewReport, policy: ReportIntakePolicy): Promise<ReportIntakeResult | undefined>;
  /** Claim, resolve or dismiss, only if the report is still in one of `from`. undefined when the key was claimed before. */
  transitionReport(key: string, input: ReportTransition): Promise<TransitionResult | undefined>;
  /**
   * Opens the case in the report's guild and marks the report escalated with its number, together, only if the
   * report is still in one of `from`. undefined when the key was claimed before.
   */
  escalateReport(
    key: string,
    input: { guildId: Snowflake; reportId: string; from: readonly ReportStatus[]; case: EscalationCase & { reason: string } },
  ): Promise<TransitionResult | undefined>;
  /** Executor bookkeeping once the queue item is posted. */
  setReportQueueMessage(guildId: Snowflake, reportId: string, messageId: Snowflake): Promise<void>;
  getReport(guildId: Snowflake, reportId: string): Promise<ReportRecord | undefined>;
  /** The newest open or claimed report on this member that is not itself a duplicate. */
  findOpenReport(guildId: Snowflake, reportedUserId: Snowflake): Promise<ReportRecord | undefined>;
  /** When this member last filed a report, duplicates included. */
  lastReportAt(guildId: Snowflake, reporterId: Snowflake): Promise<Date | undefined>;
  /** false when the key was claimed before. */
  setReportIntakeMuted(
    key: string,
    input: { guildId: Snowflake; userId: Snowflake; muted: boolean; actorId: Snowflake; reason: string },
  ): Promise<boolean>;
  isReportIntakeMuted(guildId: Snowflake, userId: Snowflake): Promise<boolean>;

  /** undefined when nothing was stored for the guild: use the config's safety.killSwitch then (see killSwitchOf). */
  getKillSwitch(guildId: Snowflake): Promise<KillSwitchState | undefined>;
  /**
   * Writes the change only if the state in force (stored, else `configured`) is still `from`, checked in the same
   * transaction as the claim and the write, so two racing changes cannot both land. undefined when the key was
   * claimed before.
   */
  setKillSwitch(key: string, input: KillSwitchChange): Promise<KillSwitchResult | undefined>;

  /** The member's boost period that has not ended, if any. There is at most one per member. */
  openBoostPeriod(guildId: Snowflake, userId: Snowflake): Promise<BoostPeriod | undefined>;
  /** Every boost period in the guild that has not ended (one per boosting member, so few rows). */
  openBoostPeriods(guildId: Snowflake): Promise<readonly BoostPeriod[]>;
  /** The member's boost period that started at `startedAt`, open or closed. There is at most one per start. */
  boostPeriod(guildId: Snowflake, userId: Snowflake, startedAt: Date): Promise<BoostPeriod | undefined>;
  /**
   * Opens a boost period, only if the member has none open, none with the same start, and none that started later
   * (open or closed: a member's boost start only moves forward, so an older start is from a stale event). All three
   * are checked in the same transaction (in SQL a partial unique index on the open period and a unique index on the
   * start, plus a read of the member's latest start under a lock). A refused open writes nothing. When it opens
   * one, any earlier period of the member that ended after input.startedAt is capped to end then, in the same
   * transaction: an end observed late (a REST check or an end dispatch received after the new boost began) never
   * leaves two periods overlapping. undefined when the key was claimed before.
   */
  startBoostPeriod(key: string, input: BoostPeriodStart): Promise<BoostPeriodResult | undefined>;
  /**
   * Sets endedAt on the member's open period that started at input.startedAt, and marks it superseded in the same
   * write when input.superseded is set; 'unchanged' when there is no such open period. undefined when the key was
   * claimed before.
   */
  endBoostPeriod(key: string, input: BoostPeriodEnd): Promise<BoostPeriodResult | undefined>;
  /**
   * Clears endedAt on the member's period that started at input.startedAt, only if it ended at input.endedAt, was not
   * superseded, the member has no other period open, and no period of the member started later; 'unchanged'
   * otherwise. Caps earlier periods as startBoostPeriod does. undefined
   * when the key was claimed before.
   */
  reopenBoostPeriod(key: string, input: BoostPeriodReopen): Promise<BoostPeriodResult | undefined>;
}

/** The kill switch in force: the stored state if a moderator ever set one, otherwise the configured starting state. */
export async function killSwitchOf(
  read: Pick<Store, 'getKillSwitch'>,
  guildId: Snowflake,
  configured: KillSwitchState,
): Promise<KillSwitchState> {
  return (await read.getKillSwitch(guildId)) ?? configured;
}

const READ_METHODS = [
  'getCase',
  'listCases',
  'getKillSwitch',
  'getReport',
  'findOpenReport',
  'lastReportAt',
  'isReportIntakeMuted',
  'openBoostPeriod',
  'openBoostPeriods',
  'boostPeriod',
] as const satisfies readonly (keyof Store)[];

/**
 * What handlers may read. There are no writes here: handlers change state only by returning effects, and decisions
 * that must not race (report intake, staff moves) are rechecked by the store when the effect runs.
 */
export type ReadPort = Pick<Store, (typeof READ_METHODS)[number]>;

/** A ReadPort over a Store that exposes only the read methods, so a handler cannot reach a write by casting. */
export function readPortOf(store: Store): ReadPort {
  return Object.freeze({
    getCase: store.getCase.bind(store),
    listCases: store.listCases.bind(store),
    getKillSwitch: store.getKillSwitch.bind(store),
    getReport: store.getReport.bind(store),
    findOpenReport: store.findOpenReport.bind(store),
    lastReportAt: store.lastReportAt.bind(store),
    isReportIntakeMuted: store.isReportIntakeMuted.bind(store),
    openBoostPeriod: store.openBoostPeriod.bind(store),
    openBoostPeriods: store.openBoostPeriods.bind(store),
    boostPeriod: store.boostPeriod.bind(store),
  });
}
