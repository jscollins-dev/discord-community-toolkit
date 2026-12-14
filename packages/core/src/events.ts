/** A Discord ID. Kept as a string: snowflakes do not fit in a JS number. */
export type Snowflake = string;

/**
 * Normalized events handed to feature handlers. Adapters (for example discord-node) build these from
 * Gateway payloads; features never see discord.js objects.
 */
export interface MessageCreated {
  readonly kind: 'message.created';
  /** Stable for the same Discord event, so replays after a Gateway resume produce the same effect keys. */
  readonly eventId: string;
  readonly guildId: Snowflake;
  readonly channelId: Snowflake;
  readonly messageId: Snowflake;
  readonly authorId: Snowflake;
  readonly authorIsBot: boolean;
  /** Present only when Message Content is enabled for automod. Evaluated in memory, never stored. */
  readonly content?: string;
  readonly mentionCount: number;
  readonly createdAt: Date;
}

export interface MemberJoined {
  readonly kind: 'member.joined';
  readonly eventId: string;
  readonly guildId: Snowflake;
  readonly userId: Snowflake;
  readonly accountCreatedAt: Date;
  readonly joinedAt: Date;
}

export type CommunityEvent = MessageCreated | MemberJoined;
