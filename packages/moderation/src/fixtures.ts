import type { ModerationContext, ModerationRequest } from './types.js';

/** Placeholder IDs; no real member data. */
export const fixtures = {
  context: {
    guildId: '100000000000000001',
    moderatorId: '100000000000000300',
    requestId: 'interaction-1',
    modLogChannelId: '100000000000000002',
  } satisfies ModerationContext,
  warn: { action: 'warn', targetUserId: '100000000000000200', reason: 'Spamming invites in #general' } satisfies ModerationRequest,
  timeout: { action: 'timeout', targetUserId: '100000000000000200', reason: 'Repeated spam after a warning', durationMs: 60 * 60 * 1000 } satisfies ModerationRequest,
};
