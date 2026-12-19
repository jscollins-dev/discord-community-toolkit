import { CHANNEL_LOCK_PERMISSIONS, type ChannelLockPermission, type ChannelLockState, type ChannelLockStep, type DiscordPort } from '@dctk/core';
import { OverwriteType, PermissionFlagsBits, RESTJSONErrorCodes, type Client, type PermissionOverwrites } from 'discord.js';
import { buttonRows } from './components.js';

/** Nothing the bot posts pings anyone: no users, roles, @everyone or reply author. */
const NO_MENTIONS = { parse: [], repliedUser: false } as const;


const stateOf = (overwrite: PermissionOverwrites | undefined): ChannelLockState =>
  Object.fromEntries(
    CHANNEL_LOCK_PERMISSIONS.map((p) => [p, overwrite?.allow.has(p) ? 'allow' : overwrite?.deny.has(p) ? 'deny' : 'inherit']),
  ) as ChannelLockState;

const all = (value: 'allow' | 'deny', permissions: readonly ChannelLockPermission[] = CHANNEL_LOCK_PERMISSIONS) =>
  Object.fromEntries(permissions.map((p) => [p, value])) as Partial<ChannelLockState>;

const LOCK_BITS = CHANNEL_LOCK_PERMISSIONS.reduce((bits, p) => bits | PermissionFlagsBits[p], 0n);
const onlyLockBits = (overwrite: PermissionOverwrites) => ((overwrite.allow.bitfield | overwrite.deny.bitfield) & ~LOCK_BITS) === 0n;

const GONE: readonly unknown[] = [
  RESTJSONErrorCodes.UnknownMember,
  RESTJSONErrorCodes.UnknownUser,
  RESTJSONErrorCodes.UnknownRole,
  RESTJSONErrorCodes.UnknownPermissionOverwrite,
];
/** Discord says the role, member or overwrite no longer exists. */
const isGone = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && GONE.includes(error.code);

/** DiscordPort backed by discord.js. Every member and channel action carries the reason into Discord's audit log. */
export function createDiscordJsPort(client: Client): DiscordPort {
  const sendable = async (channelId: string) => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`cannot send to channel ${channelId}`);
    return channel;
  };

  /** The channel, read fresh, so a lock never works from stale overwrites. */
  const lockable = async (guildId: string, channelId: string) => {
    const guild = await client.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId, { force: true });
    if (!channel || !('permissionOverwrites' in channel)) throw new Error(`channel ${channelId} has no permission overwrites`);
    return { guild, channel };
  };

  return {
    async deleteMessage({ channelId, messageId }) {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) throw new Error(`channel ${channelId} is not a text channel`);
      await channel.messages.delete(messageId);
    },
    async timeoutMember({ guildId, userId, durationMs, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.members.edit(userId, { communicationDisabledUntil: new Date(Date.now() + durationMs), reason });
    },
    async untimeoutMember({ guildId, userId, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.members.edit(userId, { communicationDisabledUntil: null, reason });
    },
    async kickMember({ guildId, userId, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.members.kick(userId, reason);
    },
    async banMember({ guildId, userId, deleteMessageSeconds, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.bans.create(userId, { reason, deleteMessageSeconds });
    },
    async unbanMember({ guildId, userId, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.bans.remove(userId, reason);
    },
    async setSlowmode({ guildId, channelId, seconds, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.channels.edit(channelId, { rateLimitPerUser: seconds, reason });
    },
    async describeChannel({ guildId, channelId }) {
      const guild = await client.guilds.fetch(guildId);
      const channel = await guild.channels.fetch(channelId, { force: true });
      if (channel?.isThread()) return { thread: true, ...(channel.parentId ? { parentId: channel.parentId } : {}) };
      if (!channel?.parentId) return { thread: false };
      // A category the bot may not read leaves `synced` unknown; it must not stop a lock.
      const parent = await guild.channels.fetch(channel.parentId, { force: true }).catch(() => null);
      if (!parent) return { thread: false };
      const synced = 'permissionsLocked' in channel ? channel.permissionsLocked : null;
      return { thread: false, ...(synced === null ? {} : { synced }) };
    },
    async planChannelLock({ guildId, channelId, exemptRoleIds }) {
      const { guild, channel } = await lockable(guildId, channelId);
      const me = await guild.members.fetchMe();
      const exempt = new Set(exemptRoleIds.filter((id) => id !== guild.id && guild.roles.cache.has(id)));
      const entry = (id: string, type: 'role' | 'member', lockTo: 'allow' | 'deny', allowed?: readonly ChannelLockPermission[]): ChannelLockStep => {
        const current = channel.permissionOverwrites.cache.get(id);
        return { id, type, lockTo, existed: current !== undefined, before: stateOf(current), set: all(lockTo, allowed) };
      };
      // A lock never hands a staff role something it lacked: no denied bit is flipped, and only a bit held server-wide
      // (by the role or @everyone) is allowed.
      const staff = [...exempt].flatMap((id) => {
        const held = guild.roles.cache.get(id)!.permissions;
        const overwrite = channel.permissionOverwrites.cache.get(id);
        const allowed = CHANNEL_LOCK_PERMISSIONS.filter((p) => !overwrite?.deny.has(p) && (held.has(p) || guild.roles.everyone.permissions.has(p)));
        return allowed.length > 0 ? [entry(id, 'role', 'allow', allowed)] : [];
      });
      const denied: ChannelLockStep[] = [entry(guild.id, 'role', 'deny')];
      for (const overwrite of channel.permissionOverwrites.cache.values()) {
        const { id } = overwrite;
        if (id === guild.id || id === me.id || exempt.has(id) || !CHANNEL_LOCK_PERMISSIONS.some((p) => overwrite.allow.has(p))) continue;
        if (overwrite.type === OverwriteType.Role) {
          // The bot's own managed role: only the bot holds it.
          if (guild.roles.cache.get(id)?.tags?.botId !== me.id) denied.push(entry(id, 'role', 'deny'));
          continue;
        }
        // A member who left keeps the overwrite and counts as not exempt. Any other failure stops the lock here.
        const member = await guild.members.fetch({ user: id, force: true }).catch((error: unknown) => {
          if (isGone(error)) return undefined;
          throw error;
        });
        if (id !== guild.ownerId && !member?.roles.cache.some((r) => exempt.has(r.id))) denied.push(entry(id, 'member', 'deny'));
      }
      return [entry(me.id, 'member', 'allow'), ...staff, ...denied];
    },
    async setChannelOverwrite(input) {
      const { guild, channel } = await lockable(input.guildId, input.channelId);
      const { id, permissions, reason } = input;
      const current = channel.permissionOverwrites.cache.get(id);
      if ((input.type === 'role' && !guild.roles.cache.has(id)) || (input.restore && !current)) return;
      const named = CHANNEL_LOCK_PERMISSIONS.filter((p) => permissions[p] !== undefined);
      // Created by the lock and holding nothing but the lock permissions: remove it rather than leave it empty.
      const remove = input.restore && !input.existed && current !== undefined && onlyLockBits(current) && CHANNEL_LOCK_PERMISSIONS.every((p) => permissions[p] === 'inherit');
      // Nothing to change: no write, so one Discord would reject cannot hold up the rest of an unlock.
      if (!remove && current && named.every((p) => stateOf(current)[p] === permissions[p])) return;
      await input.beforeWrite();
      try {
        if (remove) {
          await channel.permissionOverwrites.delete(id, reason);
          return;
        }
        const options = Object.fromEntries(named.map((p) => [p, permissions[p] === 'allow' ? true : permissions[p] === 'deny' ? false : null]));
        await channel.permissionOverwrites.edit(id, options, { reason, type: input.type === 'role' ? OverwriteType.Role : OverwriteType.Member });
      } catch (error) {
        if (!isGone(error)) throw error;
      }
    },
    async sendDirectMessage({ guildId, userId, content }) {
      // A DM arrives outside the server, so a bold first line names the server it is about. Discord's DM header
      // already shows the bot's name, so the line is left out when that name matches the server's (trimmed, any
      // case). No server name (fetch failed): no line, the text still stands.
      const name = await client.guilds.fetch(guildId).then((g) => g.name, () => undefined);
      const botName = client.user ? (client.user.globalName ?? client.user.username) : undefined;
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
      const text = name && !(botName && same(botName, name)) ? `**${name}**\n${content}` : content;
      await client.users.send(userId, { content: text, allowedMentions: NO_MENTIONS });
    },
    async sendMessage({ channelId, content, buttons }) {
      const channel = await sendable(channelId);
      const message = await channel.send({ content, components: buttonRows(buttons ?? []), allowedMentions: NO_MENTIONS });
      return { messageId: message.id };
    },
    async editMessage({ channelId, messageId, content, buttons }) {
      const channel = await sendable(channelId);
      await channel.messages.edit(messageId, { content, components: buttonRows(buttons ?? []), allowedMentions: NO_MENTIONS });
    },
  };
}
