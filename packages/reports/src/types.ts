import type { Snowflake } from '@dctk/core';

/**
 * A member report, filed from a message's context menu or a /report command. Phase 1 queues it for
 * moderators. Stored: who reported, who/what was reported, the reporter's own words. Not stored: the
 * reported message's text; moderators open the message link instead.
 */
export interface ReportInput {
  readonly guildId: Snowflake;
  readonly reporterId: Snowflake;
  readonly reportedUserId: Snowflake;
  readonly messageLink?: string;
  readonly reason: string;
}

export type ReportStatus = 'open' | 'actioned' | 'dismissed';
