import { describe, expect, it } from 'vitest';
import { fixtures } from './index.js';

describe('report fixtures', () => {
  it('point at a message by link instead of copying its text', () => {
    expect(fixtures.messageReport.messageLink).toMatch(/^https:\/\/discord\.com\/channels\//);
    expect(Object.keys(fixtures.messageReport)).not.toContain('content');
  });
});
