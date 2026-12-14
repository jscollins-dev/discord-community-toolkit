import { defineBlueprint } from './blueprint.js';
import { defineConfig } from './schema.js';

/** Placeholder IDs only. Replace them with your own server's IDs in your private config. */
export const exampleConfig = defineConfig({
  guildId: '100000000000000001',
  channels: {
    modLog: '100000000000000002',
    reports: '100000000000000003',
  },
  roles: {
    moderators: ['100000000000000004'],
  },
  modules: {
    automod: { enabled: true, messageContent: false },
  },
});

export const exampleBlueprint = defineBlueprint({
  roles: [
    { key: 'moderator', name: 'Moderator', color: '#3b82f6' },
    { key: 'member', name: 'Member' },
  ],
  categories: [
    { key: 'community', name: 'Community' },
    { key: 'staff', name: 'Staff' },
  ],
  channels: [
    { key: 'welcome', name: 'welcome', type: 'text', category: 'community' },
    { key: 'general', name: 'general', type: 'text', category: 'community' },
    { key: 'mod-log', name: 'mod-log', type: 'text', category: 'staff', visibleTo: ['moderator'] },
    { key: 'reports', name: 'reports', type: 'forum', category: 'staff', visibleTo: ['moderator'] },
  ],
});
