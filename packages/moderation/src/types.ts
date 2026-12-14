import type { Snowflake } from '@dctk/core';

/**
 * A moderator's request, as parsed from a slash command. Phase 1 turns each into effects:
 * the Discord action, a numbered case, and a mod-log entry. A reason is always required.
 */
export type ModerationRequest =
  | { readonly action: 'warn'; readonly targetUserId: Snowflake; readonly reason: string }
  | { readonly action: 'timeout'; readonly targetUserId: Snowflake; readonly reason: string; readonly durationMs: number }
  | { readonly action: 'kick'; readonly targetUserId: Snowflake; readonly reason: string }
  | { readonly action: 'ban'; readonly targetUserId: Snowflake; readonly reason: string; readonly deleteMessageSeconds: number };

export interface ModerationContext {
  readonly guildId: Snowflake;
  readonly moderatorId: Snowflake;
  /** The interaction ID: makes the effect keys stable if Discord retries delivery. */
  readonly requestId: string;
  readonly modLogChannelId: Snowflake;
}

/** Longest timeout Discord allows. */
export const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;
