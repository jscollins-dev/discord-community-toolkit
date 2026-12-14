import type { ReportInput } from './types.js';

/** Placeholder IDs; no real member data. */
export const fixtures = {
  messageReport: {
    guildId: '100000000000000001',
    reporterId: '100000000000000400',
    reportedUserId: '100000000000000200',
    messageLink: 'https://discord.com/channels/100000000000000001/100000000000000010/100000000000000100',
    reason: 'Posted a fake giveaway link',
  } satisfies ReportInput,
};
