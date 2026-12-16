import { CHANNEL_LOCK_PERMISSIONS, type ChannelLockState, type DiscordPort } from '@dctk/core';
import type { Client } from 'discord.js';
import { buttonRows } from './components.js';

/** Nothing the bot posts pings anyone: no users, roles, @everyone or reply author. */
const NO_MENTIONS = { parse: [], repliedUser: false } as const;


/** DiscordPort backed by discord.js. Every member and channel action carries the reason into Discord's audit log. */
export function createDiscordJsPort(client: Client): DiscordPort {
  const sendable = async (channelId: string) => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error(`cannot send to channel ${channelId}`);
    return channel;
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
    async setChannelLock(input) {
      const guild = await client.guilds.fetch(input.guildId);
      const channel = await guild.channels.fetch(input.channelId);
      if (!channel || !('permissionOverwrites' in channel)) throw new Error(`channel ${input.channelId} has no permission overwrites`);
      const current = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
      const before = Object.fromEntries(
        CHANNEL_LOCK_PERMISSIONS.map((p) => [p, current?.allow.has(p) ? 'allow' : current?.deny.has(p) ? 'deny' : 'inherit']),
      ) as ChannelLockState;
      const next = input.locked
        ? Object.fromEntries(CHANNEL_LOCK_PERMISSIONS.map((p) => [p, false]))
        : Object.fromEntries(CHANNEL_LOCK_PERMISSIONS.map((p) => [p, input.restore[p] === 'allow' ? true : input.restore[p] === 'deny' ? false : null]));
      await channel.permissionOverwrites.edit(guild.roles.everyone, next, { reason: input.reason });
      return before;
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
