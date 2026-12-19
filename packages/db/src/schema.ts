import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// Same values as @dctk/core's CASE_TYPES, ReportStatus and KillSwitchState. db may not import core (package
// boundaries), so the lists are repeated here; change both together.
const CASE_TYPES = [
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
/** 'automod' is the scaffold's case action; rows may still carry it. */
const LEGACY_CASE_ACTIONS = ['automod'] as const;
const CASE_STATUSES = ['open', 'closed'] as const;
const REPORT_STATUSES = ['open', 'claimed', 'resolved', 'dismissed', 'escalated'] as const;
const KILL_SWITCH_STATES = ['normal', 'pause-automation', 'full-stop'] as const;
const CLAIM_OUTCOMES = ['claimed', 'applied', 'failed'] as const;
const INTAKE_RESULTS = ['created', 'folded', 'cooldown', 'muted'] as const;

/** `column IN ('a', 'b')` with the values inlined: DDL takes no bind parameters. The lists are constants above. */
function oneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  return sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`;
}


/**
 * Moderation cases. Append-only by convention: corrections are new cases that reference the old one.
 * Message text is never stored here; reason is the moderator's or rule's own words, metadata holds small facts.
 *
 * Phase 1 changes are additive so an older release keeps running against the new schema: new columns are
 * nullable or have defaults, and target_user_id no longer requires a value (channel and kill-switch cases have
 * no target; the v0.1.0 bot only inserts into this table and reads max(case_number), so it tolerates NULLs).
 * Writers set both action (kept for older releases) and type to the same value; readers use caseTypeOf().
 * Case numbers are allocated under pg_advisory_xact_lock(hashtext('mod_cases:' || guild_id)), the same lock
 * v0.1.0 takes, so old and new releases never hand out the same number.
 */
export const modCases = pgTable(
  'mod_cases',
  {
    guildId: text('guild_id').notNull(),
    caseNumber: integer('case_number').notNull(),
    /** Null for channel actions and kill-switch changes. */
    targetUserId: text('target_user_id'),
    /** Null when an automated rule opened the case. */
    moderatorId: text('moderator_id'),
    /** Scaffold column, kept so older releases still run. New writers store the case type here too. */
    action: text('action', { enum: [...CASE_TYPES, ...LEGACY_CASE_ACTIONS] }).notNull(),
    /** Null on rows written before Phase 1; see caseTypeOf(). */
    type: text('type', { enum: CASE_TYPES }),
    reason: text('reason').notNull(),
    /** The automod rule that opened the case. */
    ruleId: text('rule_id'),
    channelId: text('channel_id'),
    /** Only a link someone supplied; never the message's text. */
    messageLink: text('message_link'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    status: text('status', { enum: CASE_STATUSES }).notNull().default('open'),
    /** Small facts such as the DM outcome. Never message text. */
    metadata: jsonb('metadata').$type<Record<string, string | number | boolean | null>>().notNull().default({}),
    /** The recordCase effect's key (unique across the store), so a replay writes no second case. */
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.caseNumber] }),
    uniqueIndex('mod_cases_idempotency_key').on(t.idempotencyKey),
    index('mod_cases_target').on(t.guildId, t.targetUserId),
    check('mod_cases_type_valid', sql`${t.type} is null or ${oneOf(t.type, CASE_TYPES)}`),
    check('mod_cases_status_valid', oneOf(t.status, CASE_STATUSES)),
  ],
);

/**
 * The case type of a stored row. Rows from before Phase 1 have type NULL: their action is the type, except the
 * scaffold's 'automod', which is an 'automod-alert'. Such rows also read as status 'open' and metadata {} (the
 * column defaults), with rule_id, channel_id, message_link and expires_at NULL.
 */
export function caseTypeOf(row: { readonly type: (typeof CASE_TYPES)[number] | null; readonly action: (typeof modCases.$inferSelect)['action'] }): (typeof CASE_TYPES)[number] {
  if (row.type !== null) return row.type;
  return row.action === 'automod' ? 'automod-alert' : row.action;
}

/** Moderator notes on a case, in their own words. */
export const caseNotes = pgTable(
  'case_notes',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    guildId: text('guild_id').notNull(),
    caseNumber: integer('case_number').notNull(),
    authorId: text('author_id').notNull(),
    text: text('text').notNull(),
    /** The addCaseNote effect's key. */
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('case_notes_case').on(t.guildId, t.caseNumber),
    uniqueIndex('case_notes_idempotency_key').on(t.idempotencyKey),
    foreignKey({ name: 'case_notes_case_fk', columns: [t.guildId, t.caseNumber], foreignColumns: [modCases.guildId, modCases.caseNumber] }),
    check('case_notes_text_present', sql`btrim(${t.text}) <> ''`),
  ],
);

/**
 * A locked channel's prior permission overwrites, written before the lock touches Discord and deleted once an
 * unlock has put them back. One row per locked channel; an unlock of a lock from an earlier release leaves a row
 * that marks its lock cases as done.
 */
export const channelLocks = pgTable(
  'channel_locks',
  {
    guildId: text('guild_id').notNull(),
    channelId: text('channel_id').notNull(),
    /** core's ChannelLockEntry[] (db may not import core). IDs and permission states only. */
    overwrites: jsonb('overwrites')
      .$type<
        readonly {
          id: string;
          type: 'role' | 'member';
          lockTo: 'allow' | 'deny';
          existed: boolean;
          before: Record<'SendMessages' | 'SendMessagesInThreads' | 'CreatePublicThreads' | 'CreatePrivateThreads', 'allow' | 'deny' | 'inherit'>;
          synced?: boolean;
          priorUnknown?: boolean;
          closedThroughCase?: number;
        }[]
      >()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.channelId] })],
);

/**
 * Member reports. Stored: who reported whom, the reporter's own words, a message link if given. Never the
 * reported message's text.
 */
export const reports = pgTable(
  'reports',
  {
    guildId: text('guild_id').notNull(),
    /** The /report interaction ID. */
    reportId: text('report_id').notNull(),
    reporterId: text('reporter_id').notNull(),
    reportedUserId: text('reported_user_id').notNull(),
    reason: text('reason').notNull(),
    messageLink: text('message_link'),
    status: text('status', { enum: REPORT_STATUSES }).notNull().default('open'),
    claimedBy: text('claimed_by'),
    resolutionReason: text('resolution_reason'),
    /** Later reports folded into this one. */
    duplicateCount: integer('duplicate_count').notNull().default(0),
    /** Set on a report that was folded into an earlier one; it gets no queue item but counts for cooldowns. */
    duplicateOf: text('duplicate_of'),
    queueMessageId: text('queue_message_id'),
    /** The case an escalation opened, always in this report's guild (the store takes the case's guild from the report). */
    caseNumber: integer('case_number'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.reportId] }),
    index('reports_reported_user').on(t.guildId, t.reportedUserId, t.status),
    index('reports_reporter').on(t.guildId, t.reporterId, t.createdAt),
    foreignKey({ name: 'reports_case_fk', columns: [t.guildId, t.caseNumber], foreignColumns: [modCases.guildId, modCases.caseNumber] }),
    foreignKey({ name: 'reports_duplicate_of_fk', columns: [t.guildId, t.duplicateOf], foreignColumns: [t.guildId, t.reportId] }),
    check('reports_status_valid', oneOf(t.status, REPORT_STATUSES)),
    check('reports_duplicate_count_nonnegative', sql`${t.duplicateCount} >= 0`),
    check('reports_not_own_duplicate', sql`${t.duplicateOf} is null or ${t.duplicateOf} <> ${t.reportId}`),
    check('reports_claimed_has_claimer', sql`${t.status} <> 'claimed' or ${t.claimedBy} is not null`),
    check('reports_escalated_has_case', sql`${t.status} <> 'escalated' or ${t.caseNumber} is not null`),
    check('reports_closed_has_reason', sql`${t.status} not in ('resolved', 'dismissed') or ${t.resolutionReason} is not null`),
  ],
);

/**
 * Every report submission's identity, whatever the intake decided (created, folded, cooldown, muted), inserted in
 * the same transaction as the decision. A second submission of the same /report interaction, under any effect key,
 * hits this primary key and writes nothing.
 */
export const reportIntakes = pgTable(
  'report_intakes',
  {
    guildId: text('guild_id').notNull(),
    reportId: text('report_id').notNull(),
    result: text('result', { enum: INTAKE_RESULTS }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.reportId] }), check('report_intakes_result_valid', oneOf(t.result, INTAKE_RESULTS))],
);

/** Members whose reports staff have muted. */
export const reportIntakeMutes = pgTable(
  'report_intake_mutes',
  {
    guildId: text('guild_id').notNull(),
    userId: text('user_id').notNull(),
    muted: boolean('muted').notNull(),
    /** The moderator's reason for the latest change. */
    reason: text('reason').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.userId] })],
);

/**
 * What a record write decided, as stored in applied_effects.result: core's RecordResult (db may not import core).
 * Small facts only, never message text: { result: 'written', caseNumber? }, an intake decision ('created',
 * 'folded' with `into`, 'cooldown', 'muted'), or a transition or kill-switch result ('applied' with caseNumber?, or
 * 'conflict' with `status` or `current`), or a boost period's 'written' or 'unchanged'.
 */
export type StoredRecordResult = { readonly result: string } & Readonly<Record<string, string | number | null>>;

/**
 * One row per claimed effect key, unique across the store, so a replay cannot apply the same action twice.
 * Claim-before-apply: the row is inserted with outcome 'claimed' before the effect runs, then set to 'applied' or
 * 'failed'. Record effects insert it in the same transaction as their write, with `result` set to what the write
 * decided (Store.recordResult reads it back). Rows written by v0.1.0 (after the effect ran, without an outcome)
 * read as 'applied'.
 */
export const appliedEffects = pgTable(
  'applied_effects',
  {
    idempotencyKey: text('idempotency_key').primaryKey(),
    kind: text('kind').notNull(),
    outcome: text('outcome', { enum: CLAIM_OUTCOMES }).notNull().default('applied'),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    /**
     * What a record write decided (StoredRecordResult), written in the same transaction as the record. NULL for
     * external effects and staff posts, and for rows from v0.1.0, whose inserts do not name this column.
     */
    result: jsonb('result').$type<StoredRecordResult>(),
  },
  (t) => [check('applied_effects_outcome_valid', oneOf(t.outcome, CLAIM_OUTCOMES))],
);

/**
 * The column is plain text with no CHECK: v0.1.0 writes 'off' (its name for normal), so a rollback must still be
 * able to write it. Readers map values with killSwitchStateOf(). No row means "use the configured starting state".
 * Changes are conditional (Store.setKillSwitch): in the transaction that claims the key, take
 * pg_advisory_xact_lock(hashtext('kill_switch:' || guild_id)) (there may be no row to lock yet), read the state in
 * force, and write only if it still equals the change's `from`.
 */
export const killSwitch = pgTable('kill_switch', {
  guildId: text('guild_id').primaryKey(),
  state: text('state', { enum: [...KILL_SWITCH_STATES, 'off'] }).notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A stored kill-switch value as a current state: v0.1.0's 'off' is 'normal'; anything unknown fails safe to full-stop. */
export function killSwitchStateOf(stored: string): (typeof KILL_SWITCH_STATES)[number] {
  if (stored === 'off') return 'normal';
  return (KILL_SWITCH_STATES as readonly string[]).includes(stored) ? (stored as (typeof KILL_SWITCH_STATES)[number]) : 'full-stop';
}

/**
 * Server boosts, one row per boost: who, from when (Discord's premium_since) and until when (null while it lasts).
 * Kept for recognition (achievements later). No message content. At most one open period per member (the partial
 * unique index) and one row per member and start (boost_periods_member); Store.startBoostPeriod inserts with ON
 * CONFLICT DO NOTHING on both.
 */
export const boostPeriods = pgTable(
  'boost_periods',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    guildId: text('guild_id').notNull(),
    userId: text('user_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    // Closed because Discord reported a later boost (the reconnect check): never reopened.
    superseded: boolean('superseded').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('boost_periods_open').on(t.guildId, t.userId).where(sql`${t.endedAt} is null`),
    // One row per boost: a period closed by a stale end is reopened, never started a second time.
    uniqueIndex('boost_periods_member').on(t.guildId, t.userId, t.startedAt),
    check('boost_periods_ends_after_start', sql`${t.endedAt} is null or ${t.endedAt} >= ${t.startedAt}`),
  ],
);

export const schemaEnums = { CASE_TYPES, CASE_STATUSES, REPORT_STATUSES, KILL_SWITCH_STATES, CLAIM_OUTCOMES, INTAKE_RESULTS } as const;
