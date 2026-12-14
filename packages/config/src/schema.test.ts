import { describe, expect, it } from 'vitest';
import { exampleBlueprint, exampleConfig } from './examples.js';
import { defineBlueprint } from './blueprint.js';
import { defineConfig } from './schema.js';

const minimal = {
  guildId: '100000000000000001',
  channels: { modLog: '100000000000000002', reports: '100000000000000003' },
  roles: { moderators: ['100000000000000004'] },
  modules: {},
};

describe('defineConfig', () => {
  it('keeps Message Content off and the kill switch off by default', () => {
    const config = defineConfig(minimal);
    expect(config.modules.automod).toEqual({ enabled: false, messageContent: false });
    expect(config.safety).toEqual({ killSwitch: 'off', dryRun: false });
  });

  it('rejects IDs that are not snowflakes', () => {
    expect(() => defineConfig({ ...minimal, guildId: 'my-server' })).toThrow(/Discord ID/);
  });

  it('rejects unknown keys so typos do not pass silently', () => {
    expect(() => defineConfig({ ...minimal, channels: { ...minimal.channels, modlog: '100000000000000009' } } as never)).toThrow();
  });

  it('accepts the shipped examples', () => {
    expect(exampleConfig.modules.automod.messageContent).toBe(false);
    expect(exampleBlueprint.channels.length).toBeGreaterThan(0);
  });
});

describe('defineBlueprint', () => {
  it('rejects a channel that points at an unknown role', () => {
    expect(() =>
      defineBlueprint({
        roles: [],
        categories: [],
        channels: [{ key: 'staff', name: 'staff', type: 'text', visibleTo: ['ghost'] }],
      }),
    ).toThrow(/unknown role "ghost"/);
  });
});
