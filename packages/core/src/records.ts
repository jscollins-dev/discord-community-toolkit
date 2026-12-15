import type { Snowflake } from './events.js';

/**
 * normal: effects apply.
 * pause-automation: every effect from automation (punitive actions and alerts) is skipped; moderators act as usual.
 * full-stop: nothing is applied except kill-switch changes (so a moderator can resume) and their case.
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

/** The facts a case records. The store adds the number. */
export interface CaseFields {
  readonly guildId: Snowflake;
  readonly type: CaseType;
  /** Null for channel actions and kill-switch changes. */
  readonly targetUserId: Snowflake | null;
  /** The moderator, or null when an automod rule opened the case. */
  readonly actorId: Snowflake | null;
  /** The automod rule, when one opened the case. */
  readonly ruleId: string | null;
  readonly reason: string;
  readonly channelId: Snowflake | null;
  /** Only a link a moderator or reporter supplied; never the message's text. */
  readonly messageLink: string | null;
  /** When a timeout ends. */
  readonly expiresAt: Date | null;
  readonly metadata: CaseMetadata;
}

export interface NewCase extends CaseFields {
  /** The recordCase effect's key: creating the same case twice returns the first one. */
  readonly idempotencyKey: string;
}

export interface CaseRecord extends CaseFields {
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

export interface NewReport {
  /** The /report interaction ID: unique, and known to the pure handler. */
  readonly reportId: string;
  readonly guildId: Snowflake;
  readonly reporterId: Snowflake;
  readonly reportedUserId: Snowflake;
  /** The reporter's own words. */
  readonly reason: string;
  readonly messageLink: string | null;
  /** Set when this report was folded into an earlier open report on the same member. Kept for cooldowns. */
  readonly duplicateOf: string | null;
}

export interface ReportRecord extends NewReport {
  readonly status: ReportStatus;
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

/** A change to a report. addDuplicate increments the count, so concurrent duplicates are not lost. */
export interface ReportPatch {
  readonly status?: ReportStatus;
  readonly claimedBy?: Snowflake | null;
  readonly resolutionReason?: string | null;
  readonly addDuplicate?: boolean;
  /** Set by the executor when an escalation's case is created. */
  readonly caseNumber?: number;
  /** Set by the executor once the queue message is posted. */
  readonly queueMessageId?: Snowflake;
}
