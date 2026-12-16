import type { ToolkitConfig } from '@dctk/config';
import type { GatewayPosition, MemberBoostState, MemberJoined, MemberLeft, MemberUpdated, MessageCreated, Snowflake } from '@dctk/core';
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
export function toMemberUpdated(data: MemberUpdatePayload, receivedAt: Date = new Date(), gateway?: GatewayPosition): MemberUpdated | undefined {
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
    ...(gateway ? { gateway } : {}),
  };
}

/** member.left from a raw GUILD_MEMBER_REMOVE (sent whether or not the member was cached). */
export function toMemberLeft(data: MemberRemovePayload, receivedAt: Date = new Date(), gateway?: GatewayPosition): MemberLeft {
  return {
    kind: 'member.left',
    eventId: `member.left:${data.guild_id}:${data.user.id}:${receivedAt.getTime()}`,
    guildId: data.guild_id,
    userId: data.user.id,
    receivedAt,
    ...(gateway ? { gateway } : {}),
  };
}

/**
 * A member's boost state from the REST API (not the cache): not in the guild, or in it with premium_since. A member
 * object without premium_since is not boosting: Discord leaves the field out then. undefined when the request
 * failed for another reason, or the reply is not a member or has an unreadable premium_since, so the caller changes
 * nothing.
 */
export async function fetchMemberBoostState(client: Client, guildId: Snowflake, userId: Snowflake): Promise<MemberBoostState | undefined> {
  let raw: unknown;
  try {
    raw = await client.rest.get(Routes.guildMember(guildId, userId));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return { inGuild: false };
    return undefined;
  }
  const member = raw as Partial<APIGuildMember> | null;
  // A full member object names its user; anything else is not read as "not boosting".
  if (typeof member !== 'object' || member === null || typeof member.user?.id !== 'string') return undefined;
  const since: unknown = member.premium_since;
  if (since === undefined || since === null) return { inGuild: true, premiumSince: null };
  if (typeof since !== 'string') return undefined;
  const premiumSince = new Date(since);
  return Number.isNaN(premiumSince.getTime()) ? undefined : { inGuild: true, premiumSince };
}

/** A raw Gateway dispatch, as discord.js emits it on Events.Raw: name, sequence and data. */
export interface RawDispatch {
  readonly t: string | null;
  readonly s: number | null;
  readonly d: unknown;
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

  // Member updates, removes and READY are read from raw dispatches, which carry the Gateway sequence; READY carries
  // the session ID. A resume keeps the session and replays dispatches with their original sequence numbers.
  const sessions = new Map<number, string>();
  const onRaw = (packet: RawDispatch, shardId: number) => {
    if (packet.t === GatewayDispatchEvents.Ready) {
      const sessionId = (packet.d as { session_id?: unknown } | null)?.session_id;
      if (typeof sessionId === 'string') sessions.set(shardId, sessionId);
      // READY starts a new session (first connect, or after an invalid session); RESUMED replays what was missed instead.
      if (handlers.onSessionStarted) run('session.started', () => handlers.onSessionStarted?.());
      return;
    }
    if (packet.t !== GatewayDispatchEvents.GuildMemberUpdate && packet.t !== GatewayDispatchEvents.GuildMemberRemove) return;
    // Receipt time is read here, before the app's queue, so waiting in it moves neither the 15-minute rule nor an end.
    const receivedAt = new Date();
    const sessionId = sessions.get(shardId);
    const gateway = sessionId !== undefined && typeof packet.s === 'number' ? { sessionId, sequence: packet.s } : undefined;
    if (packet.t === GatewayDispatchEvents.GuildMemberUpdate) {
      const data = packet.d as MemberUpdatePayload;
      if (data.guild_id !== config.guildId || !handlers.onMemberUpdated) return;
      const event = toMemberUpdated(data, receivedAt, gateway);
      if (event) run(event.kind, () => handlers.onMemberUpdated?.(event));
    } else {
      const data = packet.d as MemberRemovePayload;
      if (data.guild_id !== config.guildId || !handlers.onMemberLeft) return;
      const event = toMemberLeft(data, receivedAt, gateway);
      run(event.kind, () => handlers.onMemberLeft?.(event));
    }
  };

  client.on(Events.MessageCreate, onMessage);
  client.on(Events.GuildMemberAdd, onJoin);
  client.on(Events.Raw, onRaw);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    client.off(Events.GuildMemberAdd, onJoin);
    client.off(Events.Raw, onRaw);
  };
}
