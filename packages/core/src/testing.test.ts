import { describe, expect, it } from 'vitest';
import { readPortOf } from './ports.js';
import type { NewCase } from './records.js';
import { createMemoryStore } from './testing.js';

const g = '100000000000000001';
const newCase = (key: string, guildId = g): NewCase => ({
  idempotencyKey: key,
  guildId,
  type: 'warn',
  targetUserId: '100000000000000200',
  actorId: '100000000000000300',
  ruleId: null,
  reason: 'spam',
  channelId: null,
  messageLink: null,
  expiresAt: null,
  metadata: {},
});

describe('memory store cases', () => {
  it('allocates gap-free numbers per guild under parallel creation', async () => {
    const store = createMemoryStore();
    const other = '100000000000000009';
    const results = await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => store.createCase(newCase(`a${i}`))),
      ...Array.from({ length: 20 }, (_, i) => store.createCase(newCase(`b${i}`, other))),
    ]);
    const numbers = (n: number[]) => [...n].sort((a, b) => a - b);
    expect(numbers(results.slice(0, 50).map((r) => r.caseNumber))).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(numbers(results.slice(50).map((r) => r.caseNumber))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('returns the same case for a replayed key instead of a new number', async () => {
    const store = createMemoryStore();
    const [first, replay] = await Promise.all([store.createCase(newCase('k')), store.createCase(newCase('k'))]);
    expect(replay).toEqual(first);
    expect(store.cases).toHaveLength(1);
  });

  it('lists a member\'s cases newest first', async () => {
    const store = createMemoryStore();
    await store.createCase(newCase('1'));
    await store.createCase(newCase('2'));
    const cases = await store.listCases(g, '100000000000000200', 10);
    expect(cases.map((c) => c.caseNumber)).toEqual([2, 1]);
  });
});

describe('memory store reports', () => {
  const report = (reportId: string, duplicateOf: string | null = null) => ({
    reportId,
    guildId: g,
    reporterId: '100000000000000400',
    reportedUserId: '100000000000000200',
    reason: 'fake giveaway',
    messageLink: null,
    duplicateOf,
  });

  it('finds the open report on a member, ignoring folded duplicates, and tracks the reporter cooldown', async () => {
    const at = new Date('2026-01-01T00:00:00Z');
    const store = createMemoryStore({ now: () => at });
    await store.createReport(report('r1'));
    await store.createReport(report('r2', 'r1'));
    await store.updateReport(g, 'r1', { addDuplicate: true });
    expect((await store.findOpenReport(g, '100000000000000200'))?.reportId).toBe('r1');
    expect((await store.getReport(g, 'r1'))?.duplicateCount).toBe(1);
    expect(await store.lastReportAt(g, '100000000000000400')).toEqual(at);
    await store.updateReport(g, 'r1', { status: 'resolved', resolutionReason: 'handled' });
    expect(await store.findOpenReport(g, '100000000000000200')).toBeUndefined();
  });
});

describe('readPortOf', () => {
  it('exposes reads only', () => {
    const port = readPortOf(createMemoryStore());
    expect(Object.keys(port).sort()).toEqual(
      ['findOpenReport', 'getCase', 'getKillSwitch', 'getReport', 'isReportIntakeMuted', 'lastReportAt', 'listCases'].sort(),
    );
    expect(Object.isFrozen(port)).toBe(true);
  });
});
