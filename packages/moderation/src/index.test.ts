import { describe, expect, it } from 'vitest';
import { fixtures, MAX_TIMEOUT_MS } from './index.js';

describe('moderation fixtures', () => {
  it('always carry a reason', () => {
    expect(fixtures.warn.reason.trim()).not.toBe('');
    expect(fixtures.timeout.reason.trim()).not.toBe('');
  });

  it('stay within Discord timeout limits', () => {
    expect(fixtures.timeout.durationMs).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
  });
});
