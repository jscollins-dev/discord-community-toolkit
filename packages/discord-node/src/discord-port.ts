import type { DiscordPort } from '@dctk/core';
import type { Client } from 'discord.js';

/** DiscordPort backed by discord.js. Every member action carries the reason into Discord's audit log. */
export function createDiscordJsPort(client: Client): DiscordPort {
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
    async kickMember({ guildId, userId, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.members.kick(userId, reason);
    },
    async banMember({ guildId, userId, deleteMessageSeconds, reason }) {
      const guild = await client.guilds.fetch(guildId);
      await guild.bans.create(userId, { reason, deleteMessageSeconds });
    },
    async sendMessage({ channelId, content }) {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isSendable()) throw new Error(`cannot send to channel ${channelId}`);
      await channel.send({ content, allowedMentions: { parse: [] } });
    },
  };
}
