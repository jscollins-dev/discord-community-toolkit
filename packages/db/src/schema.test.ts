import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { appliedEffects, boostPeriods, reportIntakes, caseNotes, caseTypeOf, killSwitch, killSwitchStateOf, modCases, reportIntakeMutes, reports, schemaEnums } from './schema.js';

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

describe('boost_periods', () => {
  it('allows one open period per member, and any number of ended ones', () => {
    const open = getTableConfig(boostPeriods).indexes.find((i) => i.config.name === 'boost_periods_open');
    expect(open?.config.unique).toBe(true);
    expect(open?.config.columns.map((c) => ('name' in c ? c.name : undefined))).toEqual(['guild_id', 'user_id']);
    expect(open?.config.where).toBeDefined();
  });

  it('keeps one row per member and boost start', () => {
    const member = getTableConfig(boostPeriods).indexes.find((i) => i.config.name === 'boost_periods_member');
    expect(member?.config.unique).toBe(true);
    expect(member?.config.columns.map((c) => ('name' in c ? c.name : undefined))).toEqual(['guild_id', 'user_id', 'started_at']);
    expect(member?.config.where).toBeUndefined();
  });

  it('requires a start and leaves the end open', () => {
    const byName = new Map(columns(boostPeriods).map((c) => [c.name, c]));
    expect(byName.get('started_at')?.notNull).toBe(true);
    expect(byName.get('ended_at')?.notNull).toBe(false);
    expect(byName.get('superseded')?.notNull).toBe(true);
    expect(byName.get('superseded')?.hasDefault).toBe(true);
    expect(getTableConfig(boostPeriods).checks.map((c) => c.name)).toEqual(['boost_periods_ends_after_start']);
  });
});

describe('every table', () => {
  it('has no column for message content', () => {
    for (const table of [modCases, caseNotes, reports, reportIntakeMutes, boostPeriods]) {
      expect(columns(table).some((c) => c.name.includes('content'))).toBe(false);
    }
  });

  it('uses the renamed kill switch states, reading v0.1.0\'s "off" as normal', () => {
    expect(schemaEnums.KILL_SWITCH_STATES).toEqual(['normal', 'pause-automation', 'full-stop']);
    expect(killSwitchStateOf('off')).toBe('normal');
    expect(killSwitchStateOf('pause-automation')).toBe('pause-automation');
    expect(killSwitchStateOf('garbage')).toBe('full-stop');
    expect(getTableConfig(killSwitch).checks).toEqual([]);
  });
});

describe('integrity', () => {
  const fks = (table: PgTable) =>
    getTableConfig(table).foreignKeys.map((fk) => {
      const ref = fk.reference();
      return [fk.getName(), ref.columns.map((c) => c.name), getTableConfig(ref.foreignTable).name, ref.foreignColumns.map((c) => c.name)];
    });
  const checks = (table: PgTable) => getTableConfig(table).checks.map((c) => c.name).sort();

  it('scopes every reference by guild', () => {
    expect(fks(caseNotes)).toEqual([['case_notes_case_fk', ['guild_id', 'case_number'], 'mod_cases', ['guild_id', 'case_number']]]);
    expect(fks(reports)).toEqual([
      ['reports_case_fk', ['guild_id', 'case_number'], 'mod_cases', ['guild_id', 'case_number']],
      ['reports_duplicate_of_fk', ['guild_id', 'duplicate_of'], 'reports', ['guild_id', 'report_id']],
    ]);
  });

  it('checks states, counts and required fields', () => {
    expect(checks(modCases)).toEqual(['mod_cases_status_valid', 'mod_cases_type_valid']);
    expect(checks(reports)).toEqual([
      'reports_claimed_has_claimer',
      'reports_closed_has_reason',
      'reports_duplicate_count_nonnegative',
      'reports_escalated_has_case',
      'reports_not_own_duplicate',
      'reports_status_valid',
    ]);
    expect(checks(appliedEffects)).toEqual(['applied_effects_outcome_valid']);
    expect(checks(caseNotes)).toEqual(['case_notes_text_present']);
  });

  it('keys report intake by guild and report, whatever the result', () => {
    expect(getTableConfig(reportIntakes).primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['guild_id', 'report_id']);
    expect(checks(reportIntakes)).toEqual(['report_intakes_result_valid']);
  });

  it('reads v0.1.0 effect rows as applied', () => {
    const outcome = columns(appliedEffects).find((c) => c.name === 'outcome');
    expect(outcome?.notNull).toBe(true);
    expect(outcome?.default).toBe('applied');
  });

  it('stores record results on the claim row, NULL for older and non-record rows', () => {
    const result = columns(appliedEffects).find((c) => c.name === 'result');
    expect(result?.getSQLType()).toBe('jsonb');
    expect(result?.notNull).toBe(false);
    expect(result?.hasDefault).toBe(false);
  });

  it('maps legacy case rows to a case type', () => {
    expect(caseTypeOf({ type: null, action: 'automod' })).toBe('automod-alert');
    expect(caseTypeOf({ type: null, action: 'ban' })).toBe('ban');
    expect(caseTypeOf({ type: 'unban', action: 'unban' })).toBe('unban');
  });
});
