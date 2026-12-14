import type { MemberJoined, MessageCreated } from '@dctk/core';

const base = {
  guildId: '100000000000000001',
  channelId: '100000000000000010',
  authorIsBot: false,
  createdAt: new Date('2026-01-01T00:00:00Z'),
} as const;

/** Sample events for rule tests. Placeholder IDs; no real member data. */
export const fixtures = {
  plainMessage: { ...base, kind: 'message.created', eventId: 'evt-plain', messageId: '100000000000000100', authorId: '100000000000000200', mentionCount: 0 } satisfies MessageCreated,
  massMention: { ...base, kind: 'message.created', eventId: 'evt-mass', messageId: '100000000000000101', authorId: '100000000000000201', mentionCount: 25 } satisfies MessageCreated,
  newAccountJoin: {
    kind: 'member.joined',
    eventId: 'evt-join',
    guildId: base.guildId,
    userId: '100000000000000202',
    accountCreatedAt: new Date('2025-12-31T23:00:00Z'),
    joinedAt: new Date('2026-01-01T00:00:00Z'),
  } satisfies MemberJoined,
};
