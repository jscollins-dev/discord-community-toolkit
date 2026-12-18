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
  it('keeps Message Content off and the kill switch normal by default', () => {
    const config = defineConfig(minimal);
    expect(config.modules.automod.enabled).toBe(false);
    expect(config.modules.automod.messageContent).toBe(false);
    expect(config.safety).toEqual({ killSwitch: 'normal', dryRun: false });
  });

  it('fills Phase 1 thresholds and flags with defaults', () => {
    const config = defineConfig(minimal);
    expect(config.modules.automod.joinBurst).toEqual({ joins: 10, windowSeconds: 60, slowmodeSeconds: 0, slowmodeChannelIds: [], liveSlowmode: false });
    expect(config.modules.automod.rapidPosting).toEqual({ messages: 8, distinctChannels: 3, windowSeconds: 30 });
    expect(config.modules.automod.massMention).toEqual({ mentions: 10, windowSeconds: 60 });
    expect(config.modules.moderation).toEqual({ enabled: true, dm: true, channelControls: false });
    expect(config.modules.reports).toEqual({ enabled: true, cooldownSeconds: 300, duplicateWindowSeconds: 3_600 });
  });

  it('keeps recognition off by default and needs a channel to turn it on', () => {
    expect(defineConfig(minimal).modules.recognition).toEqual({ enabled: false, boosts: {} });
    expect(() => defineConfig({ ...minimal, modules: { recognition: { enabled: true } } })).toThrow(/channelId is required/);
    expect(() => defineConfig({ ...minimal, modules: { recognition: { enabled: true, boosts: { channelId: 'recognition' } } } })).toThrow(/Discord ID/);
    const on = defineConfig({ ...minimal, modules: { recognition: { enabled: true, boosts: { channelId: '100000000000000005' } } } });
    expect(on.modules.recognition).toEqual({ enabled: true, boosts: { channelId: '100000000000000005' } });
    // A channel without enabled is allowed: set up first, switch on later.
    expect(defineConfig({ ...minimal, modules: { recognition: { boosts: { channelId: '100000000000000005' } } } }).modules.recognition.enabled).toBe(false);
  });

  it('rejects the old kill switch value and non-positive thresholds', () => {
    expect(() => defineConfig({ ...minimal, safety: { killSwitch: 'off' as never } })).toThrow();
    expect(() => defineConfig({ ...minimal, modules: { automod: { massMention: { mentions: 0 } } } })).toThrow();
    expect(() => defineConfig({ ...minimal, modules: { automod: { joinBurst: { slowmodeChannelIds: ['general'] } } } })).toThrow(/Discord ID/);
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
