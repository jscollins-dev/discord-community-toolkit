import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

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

/**
 * Moderation cases. Append-only by convention: corrections are new cases that reference the old one.
 * Message text is never stored here; reason is the moderator's or rule's own words, metadata holds small facts.
 *
 * Phase 1 changes are additive so an older release keeps running against the new schema: new columns are
 * nullable or have defaults, and target_user_id no longer requires a value (channel and kill-switch cases have
 * no target). Writers set both action (kept for older releases) and type to the same value.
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
    /** The recordCase effect's key, so a replay returns the same case instead of a new number. */
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.caseNumber] }),
    uniqueIndex('mod_cases_idempotency_key').on(t.idempotencyKey),
    index('mod_cases_target').on(t.guildId, t.targetUserId),
  ],
);

/** Moderator notes on a case, in their own words. */
export const caseNotes = pgTable(
  'case_notes',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    guildId: text('guild_id').notNull(),
    caseNumber: integer('case_number').notNull(),
    authorId: text('author_id').notNull(),
    text: text('text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('case_notes_case').on(t.guildId, t.caseNumber)],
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
    /** The case an escalation opened. */
    caseNumber: integer('case_number'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.reportId] }),
    index('reports_reported_user').on(t.guildId, t.reportedUserId, t.status),
    index('reports_reporter').on(t.guildId, t.reporterId, t.createdAt),
  ],
);

/** Members whose reports staff have muted. Muting also leaves a case note. */
export const reportIntakeMutes = pgTable(
  'report_intake_mutes',
  {
    guildId: text('guild_id').notNull(),
    userId: text('user_id').notNull(),
    muted: boolean('muted').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.userId] })],
);

/** One row per applied effect, so a Gateway replay cannot apply the same action twice. */
export const appliedEffects = pgTable('applied_effects', {
  idempotencyKey: text('idempotency_key').primaryKey(),
  kind: text('kind').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The column is plain text in the database; 'off' from the scaffold is now 'normal' (there was no data). */
export const killSwitch = pgTable('kill_switch', {
  guildId: text('guild_id').primaryKey(),
  state: text('state', { enum: KILL_SWITCH_STATES }).notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schemaEnums = { CASE_TYPES, CASE_STATUSES, REPORT_STATUSES, KILL_SWITCH_STATES } as const;
