import { describe, expect, it } from 'vitest';
import { componentCustomId, parseComponentCustomId } from './commands.js';

describe('component custom ids', () => {
  it('round-trips an id and its argument', () => {
    const customId = componentCustomId('report.resolve', '1581793427245367558');
    expect(parseComponentCustomId(customId)).toEqual({ id: 'report.resolve', arg: '1581793427245367558' });
  });

  it('rejects ids Discord or the router could not take', () => {
    expect(() => componentCustomId('Report:Resolve', 'x')).toThrow();
    expect(() => componentCustomId('report.resolve', 'x'.repeat(100))).toThrow();
    expect(parseComponentCustomId('no-separator')).toBeUndefined();
  });
});
