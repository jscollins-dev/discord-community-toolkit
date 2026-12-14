import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { modCases } from './schema.js';

describe('mod_cases', () => {
  it('requires a reason and is keyed by guild + case number', () => {
    const table = getTableConfig(modCases);
    expect(table.columns.find((c) => c.name === 'reason')?.notNull).toBe(true);
    expect(table.primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['guild_id', 'case_number']);
  });

  it('has no column for message content', () => {
    const names = getTableConfig(modCases).columns.map((c) => c.name);
    expect(names.some((n) => n.includes('content'))).toBe(false);
  });
});
