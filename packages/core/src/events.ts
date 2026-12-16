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

/**
 * Where a dispatch sits in its Gateway session: Discord numbers dispatches in a session in order, and a resume
 * replays them with their original numbers. Lets a handler drop a dispatch it already processed.
 */
export interface GatewayPosition {
  readonly sessionId: string;
  readonly sequence: number;
}

/**
 * A member's server boost state, from a member update. Member updates carry no ID or timestamp of their own, and
 * the bot keeps no member cache, so this is the boost state the update reports, not what changed: handlers compare
 * it with what is stored.
 */
export interface MemberUpdated {
  readonly kind: 'member.updated';
  /** Names the boost state the update reports, so a replay of the same state gives the same ID. */
  readonly eventId: string;
  readonly guildId: Snowflake;
  readonly userId: Snowflake;
  /** When the member's current boost started, or null when they are not boosting. */
  readonly premiumSince: Date | null;
  /**
   * When the adapter received the update, before any queue: the 15-minute thank-you rule and a boost's end time use
   * it.
   */
  readonly receivedAt: Date;
  /** The dispatch's session and sequence, when the adapter knows them. */
  readonly gateway?: GatewayPosition;
}

/** A member left the guild, was kicked or was banned. */
export interface MemberLeft {
  readonly kind: 'member.left';
  readonly eventId: string;
  readonly guildId: Snowflake;
  readonly userId: Snowflake;
  /** When the adapter received the removal, before any queue: an open boost period ends at this time. */
  readonly receivedAt: Date;
  /** The dispatch's session and sequence, when the adapter knows them. */
  readonly gateway?: GatewayPosition;
}

/** Who ran a command or pressed a button. Role IDs come from the interaction, so no member cache is needed. */
export interface ActorFacts {
  readonly userId: Snowflake;
  readonly roleIds: readonly Snowflake[];
  readonly isGuildOwner: boolean;
}

/** What a handler needs to know about a member named in a user option, to apply hierarchy rules. */
export interface MemberFacts {
  readonly userId: Snowflake;
  /** Empty when the user is not in the guild. */
  readonly roleIds: readonly Snowflake[];
  /** Position of the member's highest role; 0 (@everyone) when they have none or are not in the guild. */
  readonly highestRolePosition: number;
  readonly isBot: boolean;
  readonly inGuild: boolean;
  /**
   * True when the adapter could not confirm membership, every role, or a role's position. Handlers must refuse any
   * action against this member. The adapter also sets highestRolePosition to Number.MAX_SAFE_INTEGER then, so a
   * plain hierarchy check refuses too.
   */
  readonly incomplete?: boolean;
}

/** An option value as the adapter normalizes it: user and channel options arrive as their IDs. */
export type CommandOptionValue = string | number | boolean;

/** A slash command, normalized. Built by the adapter from the interaction; features never see discord.js. */
export interface CommandInvoked {
  readonly kind: 'command.invoked';
  /** The interaction ID. Stable across retries, so it seeds the effects' idempotency keys. */
  readonly interactionId: string;
  readonly guildId: Snowflake;
  readonly channelId: Snowflake;
  readonly commandName: string;
  readonly subcommand?: string;
  /** Options by name. Absent optional options are left out. */
  readonly options: Readonly<Record<string, CommandOptionValue>>;
  readonly actor: ActorFacts;
  readonly guildOwnerId: Snowflake;
  readonly botUserId: Snowflake;
  readonly botHighestRolePosition: number;
  /** Resolved member facts for every user option, keyed by option name. */
  readonly members: Readonly<Record<string, MemberFacts>>;
  readonly createdAt: Date;
}

/** A button press or a modal submit, normalized. */
export interface ComponentInvoked {
  readonly kind: 'component.invoked';
  readonly interactionId: string;
  readonly guildId: Snowflake;
  readonly channelId: Snowflake;
  /** As built with componentCustomId(): the component's id, then its argument. */
  readonly customId: string;
  readonly actor: ActorFacts;
  /** Modal field values by field id. Empty for buttons. */
  readonly fields: Readonly<Record<string, string>>;
  readonly createdAt: Date;
}

export type CommunityEvent = MessageCreated | MemberJoined | MemberUpdated | MemberLeft | CommandInvoked | ComponentInvoked;
