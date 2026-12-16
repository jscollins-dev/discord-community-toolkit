import { describe, expect, it } from 'vitest';
import { Permission, permissionsFor } from './permissions.js';

describe('permissionsFor', () => {
  it('never includes Administrator', () => {
    const bits = permissionsFor(['automod', 'moderation', 'reports']);
    expect(bits & Permission.Administrator).toBe(0n);
  });

  it('asks only for the base set when no feature is enabled', () => {
    const bits = permissionsFor([]);
    expect(bits & Permission.BanMembers).toBe(0n);
    expect(bits & Permission.ViewChannel).toBe(Permission.ViewChannel);
  });

  it('adds nothing for recognition: View Channel and Send Messages are in the base set', () => {
    expect(permissionsFor(['recognition'])).toBe(permissionsFor([]));
    expect(permissionsFor(['recognition']) & (Permission.ViewChannel | Permission.SendMessages)).toBe(Permission.ViewChannel | Permission.SendMessages);
  });

  it('adds ban and kick only for moderation', () => {
    expect(permissionsFor(['automod']) & Permission.BanMembers).toBe(0n);
    expect(permissionsFor(['moderation']) & Permission.BanMembers).toBe(Permission.BanMembers);
  });
});

describe('permissionsFor channel controls', () => {
  const channelBits = Permission.ManageChannels | Permission.ManageRoles;

  it('adds Manage Channels and Manage Roles only with the flag', () => {
    const all = ['automod', 'moderation', 'reports'] as const;
    expect(permissionsFor(all) & channelBits).toBe(0n);
    expect(permissionsFor(all, { channelControls: false }) & channelBits).toBe(0n);
    expect(permissionsFor(all, { channelControls: true }) & channelBits).toBe(channelBits);
  });

  it('never includes Administrator, with or without the flag', () => {
    for (const channelControls of [false, true]) {
      expect(permissionsFor(['automod', 'moderation', 'reports'], { channelControls }) & Permission.Administrator).toBe(0n);
    }
  });
});

describe('permissionsFor automod', () => {
  it('asks for nothing beyond the base set: Phase 1 automod only alerts', () => {
    expect(permissionsFor(['automod'])).toBe(permissionsFor([]));
    expect(permissionsFor(['automod']) & (Permission.ManageMessages | Permission.ModerateMembers)).toBe(0n);
  });
});
