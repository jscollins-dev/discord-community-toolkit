import type { Snowflake } from './events.js';

/**
 * normal: effects apply.
 * pause-automation: every effect from automation is skipped; moderators act as usual.
 * full-stop: nothing is applied except a moderator's resume to normal and its case.
 */
export type KillSwitchState = 'normal' | 'pause-automation' | 'full-stop';

export const KILL_SWITCH_STATES: readonly KillSwitchState[] = ['normal', 'pause-automation', 'full-stop'];

/** Everything a numbered case can record. */
export const CASE_TYPES = [
  'warn',
  'timeout',
  'untimeout',
  'kick',
  'ban',
  'unban',
  'slowmode',
  'lock',
  'unlock',
  'note',
  'automod-alert',
  'killswitch',
  'report-escalation',
] as const;

export type CaseType = (typeof CASE_TYPES)[number];

export type CaseStatus = 'open' | 'closed';

/** Whether the affected member got a DM about the action. A failed DM never blocks the action. */
export type DmStatus = 'sent' | 'failed' | 'skipped';

/**
 * Case metadata: small facts only (durations, DM outcome, counts). Never message text.
 * Values are flat so a store can keep them as JSON without a schema.
 */
export type CaseMetadata = Readonly<Record<string, string | number | boolean | null>>;

/**
 * The facts a case records, apart from its reason: the reason is the recordCase effect's own reason, so there is
 * one value to validate and store.
 */
export interface CaseFields {
  readonly guildId: Snowflake;
  readonly type: CaseType;
  /** Null for channel actions and kill-switch changes. */
  readonly targetUserId: Snowflake | null;
  /** The moderator, or null when an automod rule opened the case. */
  readonly actorId: Snowflake | null;
  /** The automod rule, when one opened the case. */
  readonly ruleId: string | null;
  readonly channelId: Snowflake | null;
  /** Only a link a moderator or reporter supplied; never the message's text. */
  readonly messageLink: string | null;
  /** When a timeout ends. */
  readonly expiresAt: Date | null;
  readonly metadata: CaseMetadata;
}

export interface NewCase extends CaseFields {
  readonly reason: string;
}

/** An escalation's case: its guild is always the report's guild, so it is not given separately. */
export type EscalationCase = Omit<CaseFields, 'guildId'>;

export interface CaseRecord extends NewCase {
  readonly caseNumber: number;
  readonly status: CaseStatus;
  readonly createdAt: Date;
}

export interface NewCaseNote {
  readonly guildId: Snowflake;
  readonly caseNumber: number;
  readonly authorId: Snowflake;
  /** The moderator's own words. */
  readonly text: string;
}

export type ReportStatus = 'open' | 'claimed' | 'resolved' | 'dismissed' | 'escalated';

export const REPORT_STATUSES: readonly ReportStatus[] = ['open', 'claimed', 'resolved', 'dismissed', 'escalated'];

/** A report as filed, apart from its reason (the submitReport effect's reason). */
export interface ReportFields {
  /** The /report interaction ID: unique, and known to the pure handler. */
  readonly reportId: string;
  readonly guildId: Snowflake;
  readonly reporterId: Snowflake;
  readonly reportedUserId: Snowflake;
  readonly messageLink: string | null;
}

export interface NewReport extends ReportFields {
  /** The reporter's own words. */
  readonly reason: string;
}

export interface ReportRecord extends NewReport {
  readonly status: ReportStatus;
  /** Set when this report was folded into an earlier open report on the same member. Kept for cooldowns. */
  readonly duplicateOf: string | null;
  readonly claimedBy: Snowflake | null;
  readonly resolutionReason: string | null;
  /** How many later reports were folded into this one. */
  readonly duplicateCount: number;
  /** The staff queue message, once posted. */
  readonly queueMessageId: Snowflake | null;
  /** The case an escalation opened. */
  readonly caseNumber: number | null;
  readonly createdAt: Date;
}

/** The intake rules the store rechecks atomically when a report is submitted. */
export interface ReportIntakePolicy {
  /** Minimum time between two reports from the same member. */
  readonly cooldownSeconds: number;
  /** An open or claimed report on the same member this recent absorbs the new one. */
  readonly duplicateWindowSeconds: number;
}

/**
 * What submitting a report did. Decided inside the store, so two reports racing cannot both pass a check.
 * created: a new open report. folded: recorded as a duplicate of `into`, whose count went up.
 * cooldown / muted: nothing recorded.
 */
export type ReportIntakeResult =
  | { readonly result: 'created' }
  | { readonly result: 'folded'; readonly into: string }
  | { readonly result: 'cooldown' }
  | { readonly result: 'muted' };

/** A staff move on a report: applied only if the report is still in one of `from`. */
export interface ReportTransition {
  readonly guildId: Snowflake;
  readonly reportId: string;
  readonly from: readonly ReportStatus[];
  readonly to: 'claimed' | 'resolved' | 'dismissed';
  readonly actorId: Snowflake;
  /** Stored as the resolution reason when `to` is resolved or dismissed. */
  readonly reason: string;
}

/** conflict: the report was not in `from` (someone else moved it first), or does not exist (status null). */
export type TransitionResult =
  | { readonly result: 'applied'; readonly caseNumber?: number }
  | { readonly result: 'conflict'; readonly status: ReportStatus | null };

/** A kill-switch change, applied only if the current state (stored, else `configured`) is still `from`. */
export interface KillSwitchChange {
  readonly guildId: Snowflake;
  readonly from: KillSwitchState;
  readonly state: KillSwitchState;
  readonly configured: KillSwitchState;
  readonly actorId: Snowflake;
}

/** conflict: another change landed first; `current` is the state in force. */
export type KillSwitchResult = { readonly result: 'applied' } | { readonly result: 'conflict'; readonly current: KillSwitchState };

/** A member's server boost, from when it started to when it ended (null while it lasts). */
export interface BoostPeriod {
  readonly guildId: Snowflake;
  readonly userId: Snowflake;
  /** Discord's premium_since for this boost. */
  readonly startedAt: Date;
  readonly endedAt: Date | null;
}

export interface BoostPeriodStart {
  readonly guildId: Snowflake;
  readonly userId: Snowflake;
  readonly startedAt: Date;
}

export interface BoostPeriodEnd extends BoostPeriodStart {
  readonly endedAt: Date;
  /**
   * The period lapsed because Discord's REST API reports a later boost: it is marked superseded in the same write, and
   * is never reopened (an update delayed from before the later boost cannot bring it back).
   */
  readonly superseded?: boolean;
}

/** Reopens the member's period that started at `startedAt` and was closed at `endedAt` (the end it undoes). */
export interface BoostPeriodReopen extends BoostPeriodStart {
  readonly endedAt: Date;
}

/**
 * A member's boost state as Discord reports it now (from the REST API), for reconciling open periods after a fresh
 * Gateway session. undefined from a lookup means it could not be read: nothing is changed on a guess.
 */
export type MemberBoostState = { readonly inGuild: false } | { readonly inGuild: true; readonly premiumSince: Date | null };

/**
 * written: the period was opened, closed or reopened. unchanged: nothing to do (a period was already open, or one
 * with that start exists, when starting; the period to close was not open; the period to reopen was not closed at
 * that time, was superseded, or another is open), so effects that depend on it do not run.
 */
export type BoostPeriodResult = { readonly result: 'written' } | { readonly result: 'unchanged' };

/**
 * What a record write decided, kept with its idempotency key in the same transaction, so a replay gets the original
 * answer: written (with the case number for a case), or the intake, transition or kill-switch result.
 */
export type RecordResult =
  | { readonly result: 'written'; readonly caseNumber?: number }
  | ReportIntakeResult
  | TransitionResult
  | KillSwitchResult
  | BoostPeriodResult;
