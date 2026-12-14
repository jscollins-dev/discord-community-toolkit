import { integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Moderation cases. Append-only by convention: corrections are new cases that reference the old one.
 * Message text is never stored here; reason is the moderator's or rule's own words.
 */
export const modCases = pgTable(
  'mod_cases',
  {
    guildId: text('guild_id').notNull(),
    caseNumber: integer('case_number').notNull(),
    targetUserId: text('target_user_id').notNull(),
    /** Null when an automated rule opened the case. */
    moderatorId: text('moderator_id'),
    action: text('action', { enum: ['warn', 'timeout', 'kick', 'ban', 'automod'] }).notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.caseNumber] })],
);

/** One row per applied effect, so a Gateway replay cannot apply the same action twice. */
export const appliedEffects = pgTable('applied_effects', {
  idempotencyKey: text('idempotency_key').primaryKey(),
  kind: text('kind').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

export const killSwitch = pgTable('kill_switch', {
  guildId: text('guild_id').primaryKey(),
  state: text('state', { enum: ['off', 'pause-automation', 'full-stop'] }).notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
