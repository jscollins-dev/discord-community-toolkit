import type { ToolkitConfig } from '@dctk/config';
import type { MemberBoostState, MemberJoined, MemberLeft, MemberUpdated, MessageCreated, Snowflake } from '@dctk/core';
import {
  Events,
  GatewayDispatchEvents,
  RESTJSONErrorCodes,
  Routes,
  type APIGuildMember,
  type Client,
  type GuildMember,
  type Message,
} from 'discord.js';
import { consoleErrorLogger, safeError, type ErrorLogger } from './log.js';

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

/** The fields of a raw GUILD_MEMBER_UPDATE payload the adapter reads. */
export interface MemberUpdatePayload {
  readonly guild_id: string;
  readonly user: { readonly id: string };
  /** ISO time the member's current boost started; null when not boosting. Absent: unknown. */
  readonly premium_since?: string | null;
}

/** The fields of a raw GUILD_MEMBER_REMOVE payload the adapter reads. */
export interface MemberRemovePayload {
  readonly guild_id: string;
  readonly user: { readonly id: string };
}

/**
 * member.updated from a raw GUILD_MEMBER_UPDATE. Read from the dispatch, not discord.js's guildMemberUpdate event,
 * which needs the member cached: the bot keeps no member cache. Undefined when the payload does not say whether the
 * member boosts (premium_since absent or unreadable), so nothing is ended on a guess.
 */
export function toMemberUpdated(data: MemberUpdatePayload, receivedAt: Date = new Date()): MemberUpdated | undefined {
  if (data.premium_since === undefined) return undefined;
  const premiumSince = data.premium_since === null ? null : new Date(data.premium_since);
  if (premiumSince !== null && Number.isNaN(premiumSince.getTime())) return undefined;
  return {
    kind: 'member.updated',
    eventId: `member.updated:${data.guild_id}:${data.user.id}:${premiumSince === null ? 'none' : premiumSince.getTime()}`,
    guildId: data.guild_id,
    userId: data.user.id,
    premiumSince,
    receivedAt,
  };
}

/** member.left from a raw GUILD_MEMBER_REMOVE (sent whether or not the member was cached). */
export function toMemberLeft(data: MemberRemovePayload, receivedAt: Date = new Date()): MemberLeft {
  return {
    kind: 'member.left',
    eventId: `member.left:${data.guild_id}:${data.user.id}:${receivedAt.getTime()}`,
    guildId: data.guild_id,
    userId: data.user.id,
    receivedAt,
  };
}

/**
 * A member's boost state from the REST API (not the cache): not in the guild, or in it with premium_since. undefined
 * when the request failed for another reason, so the caller changes nothing.
 */
export async function fetchMemberBoostState(client: Client, guildId: Snowflake, userId: Snowflake): Promise<MemberBoostState | undefined> {
  try {
    const raw = (await client.rest.get(Routes.guildMember(guildId, userId))) as APIGuildMember;
    if (raw.premium_since === undefined) return undefined;
    const premiumSince = raw.premium_since === null ? null : new Date(raw.premium_since);
    if (premiumSince !== null && Number.isNaN(premiumSince.getTime())) return undefined;
    return { inGuild: true, premiumSince };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return { inGuild: false };
    return undefined;
  }
}

export interface GatewayEventHandlers {
  onMessageCreated?(event: MessageCreated): void | Promise<void>;
  onMemberJoined?(event: MemberJoined): void | Promise<void>;
  /** Member updates (boost state) and leaves. Need the Server Members intent: intentsFor adds it for recognition. */
  onMemberUpdated?(event: MemberUpdated): void | Promise<void>;
  onMemberLeft?(event: MemberLeft): void | Promise<void>;
  /**
   * A fresh Gateway session began (READY, not RESUMED): events while the bot was away were not replayed, so the
   * app can reconcile what it stores (open boost periods) against Discord.
   */
  onSessionStarted?(): void | Promise<void>;
  /** Called when a handler throws, with sanitized facts only (see safeError). Defaults to the console. */
  onError?: ErrorLogger;
}

/**
 * Forwards the configured guild's joins, member updates, leaves and messages to the app as normalized events. Returns a function that
 * removes the listeners.
 */
export function attachGatewayEvents(client: Client, config: ToolkitConfig, handlers: GatewayEventHandlers): () => void {
  const onError = handlers.onError ?? consoleErrorLogger;
  const run = (kind: string, fn: () => void | Promise<void>) => {
    void Promise.resolve()
      .then(fn)
      .catch((error: unknown) => onError(safeError(`${kind} handler`, error)));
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

  // Receipt time is read here, before the app's queue, so waiting in it moves neither the 15-minute rule nor an end.
  const onUpdate = (data: MemberUpdatePayload) => {
    if (data.guild_id !== config.guildId || !handlers.onMemberUpdated) return;
    const event = toMemberUpdated(data, new Date());
    if (event) run(event.kind, () => handlers.onMemberUpdated?.(event));
  };
  const onRemove = (data: MemberRemovePayload) => {
    if (data.guild_id !== config.guildId || !handlers.onMemberLeft) return;
    const event = toMemberLeft(data, new Date());
    run(event.kind, () => handlers.onMemberLeft?.(event));
  };
  const onSessionReady = () => {
    if (handlers.onSessionStarted) run('session.started', () => handlers.onSessionStarted?.());
  };

  client.on(Events.MessageCreate, onMessage);
  client.on(Events.GuildMemberAdd, onJoin);
  client.ws.on(GatewayDispatchEvents.GuildMemberUpdate, onUpdate);
  client.ws.on(GatewayDispatchEvents.GuildMemberRemove, onRemove);
  // READY starts a new session (first connect, or after an invalid session); RESUMED replays what was missed instead.
  client.ws.on(GatewayDispatchEvents.Ready, onSessionReady);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    client.off(Events.GuildMemberAdd, onJoin);
    client.ws.off(GatewayDispatchEvents.GuildMemberUpdate, onUpdate);
    client.ws.off(GatewayDispatchEvents.GuildMemberRemove, onRemove);
    client.ws.off(GatewayDispatchEvents.Ready, onSessionReady);
  };
}
