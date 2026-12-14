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

  it('adds ban and kick only for moderation', () => {
    expect(permissionsFor(['automod']) & Permission.BanMembers).toBe(0n);
    expect(permissionsFor(['moderation']) & Permission.BanMembers).toBe(Permission.BanMembers);
  });
});
