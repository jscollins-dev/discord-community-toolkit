import { describe, expect, it } from 'vitest';
import { killSwitchOf, readPortOf } from './ports.js';
import type { NewCase, NewReport } from './records.js';
import { createMemoryStore } from './testing.js';

const g = '100000000000000001';
const other = '100000000000000009';
const target = '100000000000000200';
const reporter = '100000000000000400';
const mod = '100000000000000300';

const newCase = (guildId = g): NewCase => ({
  guildId,
  type: 'warn',
  targetUserId: target,
  actorId: mod,
  ruleId: null,
  reason: 'spam',
  channelId: null,
  messageLink: null,
  expiresAt: null,
  metadata: {},
});
const policy = { cooldownSeconds: 300, duplicateWindowSeconds: 3600 };
const report = (reportId: string, reporterId = reporter): NewReport => ({
  reportId,
  guildId: g,
  reporterId,
  reportedUserId: target,
  reason: 'fake giveaway',
  messageLink: null,
});

describe('memory store: claims', () => {
  it('claims a key once, even under parallel calls', async () => {
    const store = createMemoryStore();
    const results = await Promise.all(Array.from({ length: 10 }, () => store.claimEffect('k', 'sendModLog')));
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect(results.filter((r) => !r.claimed)).toHaveLength(9);
    await store.completeEffect('k', 'applied');
    expect(await store.claimEffect('k', 'sendModLog')).toEqual({ claimed: false, outcome: 'applied' });
  });

  it('shares one key space between claims and record writes, across guilds', async () => {
    const store = createMemoryStore();
    const [a, b] = await Promise.all([store.createCase('k', newCase(g)), store.createCase('k', newCase(other))]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(store.cases()).toHaveLength(1);
    expect((await store.claimEffect('k', 'sendModLog')).claimed).toBe(false);
  });
});

describe('memory store: claim snapshots', () => {
  it('cannot be used to change stored claims or the clock\'s date', async () => {
    const clock = new Date('2026-01-01T00:00:00Z');
    const store = createMemoryStore({ now: () => clock });
    await store.claimEffect('k', 'banMember');
    clock.setFullYear(2030);
    store.claims().get('k')?.claimedAt?.setFullYear(2040);
    const unfinished = await store.listUnfinishedClaims(new Date('2026-06-01T00:00:00Z'));
    expect(unfinished.map((c) => [c.key, c.claimedAt.toISOString()])).toEqual([['k', '2026-01-01T00:00:00.000Z']]);
  });
});

describe('memory store: cases', () => {
  it('allocates gap-free numbers per guild under parallel creation', async () => {
    const store = createMemoryStore();
    const results = await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => store.createCase(`a${i}`, newCase(g))),
      ...Array.from({ length: 20 }, (_, i) => store.createCase(`b${i}`, newCase(other))),
    ]);
    const sorted = (n: (number | undefined)[]) => [...n].sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(sorted(results.slice(0, 50).map((r) => r?.caseNumber))).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(sorted(results.slice(50).map((r) => r?.caseNumber))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('writes nothing for a replayed key', async () => {
    const store = createMemoryStore();
    expect(await store.createCase('k', newCase())).toEqual({ caseNumber: 1 });
    expect(await store.createCase('k', newCase())).toBeUndefined();
    expect(store.cases()).toHaveLength(1);
  });

  it('refuses a note on a missing case, like the foreign key', async () => {
    const store = createMemoryStore();
    await expect(store.addCaseNote('n', { guildId: g, caseNumber: 9, authorId: mod, text: 'x' })).rejects.toThrow(/no case/);
  });

  it('returns copies, so a reader cannot change stored dates or fields', async () => {
    const store = createMemoryStore();
    await store.createCase('k', { ...newCase(), expiresAt: new Date('2026-01-02T00:00:00Z') });
    const read = await store.getCase(g, 1);
    read?.expiresAt?.setFullYear(2000);
    (read as { reason: string }).reason = 'changed';
    const again = await store.getCase(g, 1);
    expect(again?.expiresAt?.toISOString()).toBe('2026-01-02T00:00:00.000Z');
    expect(again?.reason).toBe('spam');
  });
});

describe('memory store: report intake', () => {
  it('rechecks muted, cooldown and duplicates atomically', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const store = createMemoryStore({ now: () => now });
    const second = '100000000000000401';

    const racing = await Promise.all([store.submitReport('s1', report('r1'), policy), store.submitReport('s2', report('r2'), policy)]);
    expect(racing).toEqual([{ result: 'created' }, { result: 'cooldown' }]);

    expect(await store.submitReport('s3', report('r3', second), policy)).toEqual({ result: 'folded', into: 'r1' });
    expect((await store.getReport(g, 'r1'))?.duplicateCount).toBe(1);
    expect((await store.findOpenReport(g, target))?.reportId).toBe('r1');
    expect(await store.lastReportAt(g, second)).toEqual(now);

    await store.setReportIntakeMuted('m1', { guildId: g, userId: second, muted: true, actorId: mod, reason: 'report spam' });
    now = new Date('2026-01-01T01:00:00Z');
    expect(await store.submitReport('s4', report('r4', second), policy)).toEqual({ result: 'muted' });
    expect(await store.submitReport('s4', report('r4', second), policy)).toBeUndefined();
  });

  it('accepts each report once, whatever key it arrives under', async () => {
    const store = createMemoryStore();
    expect(await store.submitReport('s1', report('r1'), policy)).toEqual({ result: 'created' });
    expect(await store.submitReport('s1-retry', report('r1', '100000000000000401'), policy)).toBeUndefined();
    expect(store.reports()).toHaveLength(1);
    expect((await store.getReport(g, 'r1'))?.duplicateCount).toBe(0);

    await store.setReportIntakeMuted('m', { guildId: g, userId: reporter, muted: true, actorId: mod, reason: 'spam' });
    expect(await store.submitReport('s2', report('r2'), policy)).toEqual({ result: 'muted' });
    expect(await store.submitReport('s2-retry', report('r2'), policy)).toBeUndefined();
  });

  it('reserves nothing when an attempt fails before it commits', async () => {
    let failNext = true;
    const store = createMemoryStore({
      now: () => {
        if (failNext) {
          failNext = false;
          throw new Error('clock unavailable');
        }
        return new Date('2026-01-01T00:00:00Z');
      },
    });
    await expect(store.submitReport('s1', report('r1'), policy)).rejects.toThrow(/clock/);
    expect(await store.submitReport('s1', report('r1'), policy)).toEqual({ result: 'created' });
    failNext = true;
    await expect(store.createCase('c1', newCase())).rejects.toThrow(/clock/);
    expect(await store.createCase('c1', newCase())).toEqual({ caseNumber: 1 });
  });

  it('applies a staff move only from the expected state', async () => {
    const store = createMemoryStore();
    await store.submitReport('s1', report('r1'), policy);
    const claim = { guildId: g, reportId: 'r1', from: ['open'] as const, to: 'claimed' as const, actorId: mod, reason: 'claimed' };
    const [a, b] = await Promise.all([store.transitionReport('t1', claim), store.transitionReport('t2', { ...claim, actorId: reporter })]);
    expect([a, b]).toEqual([{ result: 'applied' }, { result: 'conflict', status: 'claimed' }]);
    expect((await store.getReport(g, 'r1'))?.claimedBy).toBe(mod);
  });

  it('escalates by opening the case and linking it in one step', async () => {
    const store = createMemoryStore();
    await store.submitReport('s1', report('r1'), policy);
    const { guildId: _, ...fields } = newCase(other);
    void _;
    const escalation = { guildId: g, reportId: 'r1', from: ['open', 'claimed'] as const, case: { ...fields, type: 'report-escalation' as const } };
    expect(await store.escalateReport('e1', escalation)).toEqual({ result: 'applied', caseNumber: 1 });
    expect(await store.escalateReport('e2', escalation)).toEqual({ result: 'conflict', status: 'escalated' });
    expect(await store.getReport(g, 'r1')).toMatchObject({ status: 'escalated', caseNumber: 1 });
    expect(store.cases().map((c) => [c.guildId, c.caseNumber])).toEqual([[g, 1]]);
  });
});

describe('kill switch', () => {
  it('uses the configured state until a moderator stores one', async () => {
    const store = createMemoryStore();
    expect(await killSwitchOf(store, g, 'full-stop')).toBe('full-stop');
    await store.setKillSwitch('k1', { guildId: g, from: 'full-stop', state: 'normal', configured: 'full-stop', actorId: mod });
    expect(await killSwitchOf(store, g, 'full-stop')).toBe('normal');
  });

  it('lets only one of two racing changes from the same state land', async () => {
    const store = createMemoryStore();
    const change = { guildId: g, from: 'normal' as const, configured: 'normal' as const, actorId: mod };
    const [stop, pause] = await Promise.all([
      store.setKillSwitch('k1', { ...change, state: 'full-stop' }),
      store.setKillSwitch('k2', { ...change, state: 'pause-automation' }),
    ]);
    expect([stop, pause]).toEqual([{ result: 'applied' }, { result: 'conflict', current: 'full-stop' }]);
    expect(await store.getKillSwitch(g)).toBe('full-stop');
  });
});

describe('readPortOf', () => {
  it('exposes reads only', () => {
    const port = readPortOf(createMemoryStore());
    expect(Object.keys(port).sort()).toEqual(
      ['boostPeriod', 'findOpenReport', 'getCase', 'getKillSwitch', 'getReport', 'isReportIntakeMuted', 'lastReportAt', 'listCases', 'openBoostPeriod', 'openBoostPeriods'].sort(),
    );
    expect(Object.isFrozen(port)).toBe(true);
  });
});
