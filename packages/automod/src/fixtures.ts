import type { MemberJoined, MessageCreated } from '@dctk/core';
import type { AutomodConfig } from './config.js';

/** Placeholder IDs; no real member data. Events carry no message text. */
export const ids = {
  guild: '100000000000000001',
  modLog: '100000000000000002',
  channels: ['100000000000000010', '100000000000000011', '100000000000000012', '100000000000000013'],
  member: '100000000000000200',
  other: '100000000000000201',
} as const;

export const config: AutomodConfig = {
  channels: { modLog: ids.modLog },
  modules: {
    automod: {
      joinBurst: { joins: 10, windowSeconds: 60, slowmodeSeconds: 0, slowmodeChannelIds: [], liveSlowmode: false },
      rapidPosting: { messages: 8, distinctChannels: 3, windowSeconds: 30 },
      massMention: { mentions: 10, windowSeconds: 60 },
    },
    moderation: { channelControls: false },
  },
};

export const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000);

export const message = (n: number, overrides: Partial<MessageCreated> = {}): MessageCreated => ({
  kind: 'message.created',
  eventId: `msg-${n}`,
  guildId: ids.guild,
  channelId: ids.channels[n % ids.channels.length] ?? ids.channels[0],
  messageId: `1000000000000010${String(n).padStart(2, '0')}`,
  authorId: ids.member,
  authorIsBot: false,
  mentionCount: 0,
  createdAt: at(n),
  ...overrides,
});

export const join = (n: number): MemberJoined => ({
  kind: 'member.joined',
  eventId: `join-${n}`,
  guildId: ids.guild,
  userId: `1000000000000030${String(n).padStart(2, '0')}`,
  accountCreatedAt: at(-86_400),
  joinedAt: at(n),
});
