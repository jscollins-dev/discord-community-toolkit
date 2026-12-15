import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { caseNotes, killSwitch, modCases, reportIntakeMutes, reports, schemaEnums } from './schema.js';

const columns = (table: PgTable) => getTableConfig(table).columns;

describe('mod_cases', () => {
  it('requires a reason and is keyed by guild + case number', () => {
    const table = getTableConfig(modCases);
    expect(table.columns.find((c) => c.name === 'reason')?.notNull).toBe(true);
    expect(table.primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['guild_id', 'case_number']);
  });

  it('adds Phase 1 columns without breaking older writers', () => {
    const byName = new Map(columns(modCases).map((c) => [c.name, c]));
    for (const name of ['type', 'rule_id', 'channel_id', 'message_link', 'expires_at', 'idempotency_key']) {
      expect(byName.get(name)?.notNull, name).toBe(false);
    }
    for (const name of ['status', 'metadata']) {
      expect(byName.get(name)?.hasDefault, name).toBe(true);
    }
    expect(byName.get('target_user_id')?.notNull).toBe(false);
    expect(byName.get('action')?.notNull).toBe(true);
  });

  it('makes a replayed case land on the same row', () => {
    const unique = getTableConfig(modCases).indexes.find((i) => i.config.name === 'mod_cases_idempotency_key');
    expect(unique?.config.unique).toBe(true);
  });
});

describe('every table', () => {
  it('has no column for message content', () => {
    for (const table of [modCases, caseNotes, reports, reportIntakeMutes]) {
      expect(columns(table).some((c) => c.name.includes('content'))).toBe(false);
    }
  });

  it('uses the renamed kill switch states', () => {
    expect(schemaEnums.KILL_SWITCH_STATES).toEqual(['normal', 'pause-automation', 'full-stop']);
    expect(columns(killSwitch).find((c) => c.name === 'state')?.enumValues).toEqual(['normal', 'pause-automation', 'full-stop']);
  });
});
