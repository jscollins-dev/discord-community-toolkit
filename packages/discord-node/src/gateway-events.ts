import type { ToolkitConfig } from '@dctk/config';
import type { MemberJoined, MessageCreated } from '@dctk/core';
import { Events, type Client, type GuildMember, type Message } from 'discord.js';

/** The parts of a discord.js Message the adapter reads. Content is read only when the config opts in. */
export interface MessageLike {
  readonly id: string;
  readonly guildId: string | null;
  readonly channelId: string;
  readonly author: { readonly id: string; readonly bot: boolean };
  readonly content: string;
  readonly mentions: {
    readonly everyone: boolean;
    readonly users: { readonly size: number };
    readonly roles: { readonly size: number };
  };
  readonly createdAt: Date;
}

/** The parts of a discord.js GuildMember the adapter reads on join. */
export interface JoinedMemberLike {
  readonly guild: { readonly id: string };
  readonly user: { readonly id: string; readonly createdAt: Date };
  readonly joinedTimestamp: number | null;
}

/**
 * message.created with metadata only: who, where, how many mentions. The text is attached only when
 * modules.automod.messageContent is on, for in-memory evaluation; it is never stored or logged.
 * Undefined for messages outside a guild.
 */
export function toMessageCreated(message: MessageLike, opts: { messageContent: boolean }): MessageCreated | undefined {
  if (message.guildId === null) return undefined;
  return {
    kind: 'message.created',
    // The message ID is unique and the same on a Gateway replay.
    eventId: `message.created:${message.id}`,
    guildId: message.guildId,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    authorIsBot: message.author.bot,
    ...(opts.messageContent ? { content: message.content } : {}),
    mentionCount: message.mentions.users.size + message.mentions.roles.size + (message.mentions.everyone ? 1 : 0),
    createdAt: message.createdAt,
  };
}

/**
 * member.joined. Joins have no event ID, so the ID is built from the guild, the member and the join time: a replayed
 * GUILD_MEMBER_ADD gives the same ID, a later rejoin a new one.
 */
export function toMemberJoined(member: JoinedMemberLike, receivedAt: Date = new Date()): MemberJoined {
  const joinedAt = member.joinedTimestamp === null ? receivedAt : new Date(member.joinedTimestamp);
  return {
    kind: 'member.joined',
    eventId: `member.joined:${member.guild.id}:${member.user.id}:${joinedAt.getTime()}`,
    guildId: member.guild.id,
    userId: member.user.id,
    accountCreatedAt: member.user.createdAt,
    joinedAt,
  };
}

export interface GatewayEventHandlers {
  onMessageCreated?(event: MessageCreated): void | Promise<void>;
  onMemberJoined?(event: MemberJoined): void | Promise<void>;
  /** Called when a handler throws. Gets only the event kind and the error, never message content. */
  onError?(kind: string, error: unknown): void;
}

/**
 * Forwards the configured guild's joins and messages to the app as normalized events. Returns a function that
 * removes the listeners.
 */
export function attachGatewayEvents(client: Client, config: ToolkitConfig, handlers: GatewayEventHandlers): () => void {
  const onError = handlers.onError ?? ((kind, error) => console.error(`${kind} handler failed:`, errorSummary(error)));
  const run = (kind: string, fn: () => void | Promise<void>) => {
    void Promise.resolve()
      .then(fn)
      .catch((error: unknown) => onError(kind, error));
  };

  const onMessage = (message: Message) => {
    if (message.guildId !== config.guildId || !handlers.onMessageCreated) return;
    const event = toMessageCreated(message, { messageContent: config.modules.automod.messageContent });
    if (event) run(event.kind, () => handlers.onMessageCreated?.(event));
  };
  const onJoin = (member: GuildMember) => {
    if (member.guild.id !== config.guildId || !handlers.onMemberJoined) return;
    const event = toMemberJoined(member);
    run(event.kind, () => handlers.onMemberJoined?.(event));
  };

  client.on(Events.MessageCreate, onMessage);
  client.on(Events.GuildMemberAdd, onJoin);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    client.off(Events.GuildMemberAdd, onJoin);
  };
}

/** An error's name and message only: Discord API errors can carry request bodies, which may hold member text. */
export function errorSummary(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
}
