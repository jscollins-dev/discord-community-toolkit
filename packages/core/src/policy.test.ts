import { describe, expect, it } from 'vitest';
import type { Effect, EffectOf } from './effects.js';
import { DRY_RUN_MARKER, idempotencyKeysOf, planEffects, type ExecutionMode, type PlanOptions } from './policy.js';
import type { CaseFields } from './records.js';

const g = '100000000000000001';
const modLog = '100000000000000002';
const queue = '100000000000000003';
const target = '100000000000000200';
const mod = '100000000000000300';

const caseFields = (type: CaseFields['type']): CaseFields => ({
  guildId: g,
  type,
  targetUserId: type === 'killswitch' ? null : target,
  actorId: mod,
  ruleId: null,
  reason: 'spam',
  channelId: null,
  messageLink: null,
  expiresAt: null,
  metadata: {},
});

const timeout: Effect = { kind: 'timeoutMember', idempotencyKey: 'i1:timeout', reason: 'spam', guildId: g, userId: target, durationMs: 60_000 };
const dm: Effect = { kind: 'notifyUser', idempotencyKey: 'i1:dm', reason: 'spam', guildId: g, userId: target, text: 'You were timed out.' };
const kase: EffectOf<'recordCase'> = {
  kind: 'recordCase',
  idempotencyKey: 'i1:case',
  reason: 'spam',
  case: caseFields('timeout'),
  modLog: { channelId: modLog, summary: 'Timeout <@200> for 1h: spam' },
  dmKey: 'i1:dm',
};
const log: Effect = { kind: 'sendModLog', idempotencyKey: 'i1:log', reason: 'spam', guildId: g, channelId: modLog, text: 'alert' };
const report: Effect = {
  kind: 'createReport',
  idempotencyKey: 'r1:report',
  reason: 'fake giveaway',
  report: { reportId: 'r1', guildId: g, reporterId: mod, reportedUserId: target, reason: 'fake giveaway', messageLink: null, duplicateOf: null },
};
const queueItem: Effect = { kind: 'postReportQueueItem', idempotencyKey: 'r1:queue', reason: 'fake giveaway', guildId: g, channelId: queue, reportId: 'r1', text: 'Report r1' };
const note: Effect = { kind: 'addCaseNote', idempotencyKey: 'n1', reason: 'note', guildId: g, caseNumber: 1, authorId: mod, text: 'Checked the link.' };
const ban: Effect = { kind: 'banMember', idempotencyKey: 'i2:ban', reason: 'raid', guildId: g, userId: target, deleteMessageSeconds: 0 };
const killSwitch: Effect = { kind: 'setKillSwitch', idempotencyKey: 'k1:set', reason: 'resume after review', guildId: g, state: 'normal', actorId: mod };
const killSwitchCase: Effect = {
  kind: 'recordCase',
  idempotencyKey: 'k1:case',
  reason: 'resume after review',
  case: caseFields('killswitch'),
  modLog: { channelId: modLog, summary: 'Kill switch: normal' },
};

const mode = (killSwitch: ExecutionMode['killSwitch'], dryRun = false): ExecutionMode => ({ killSwitch, dryRun });
const opts = (m: ExecutionMode, origin: PlanOptions['origin'] = 'manual', isDone: PlanOptions['isDone'] = () => false): PlanOptions => ({
  mode: m,
  origin,
  isDone,
});

describe('planEffects: reasons', () => {
  it('refuses an effect without a reason, whatever its class', () => {
    for (const effect of [timeout, kase, log, report, killSwitch]) {
      const plan = planEffects([{ ...effect, reason: '  ' }], opts(mode('normal')));
      expect(plan.run).toEqual([]);
      expect(plan.skipped[0]?.why, effect.kind).toBe('missing-reason');
    }
  });
});

describe('planEffects: normal', () => {
  it('runs everything, in order', () => {
    const effects = [dm, timeout, kase, log, report, queueItem, note];
    expect(planEffects(effects, opts(mode('normal'), 'automated')).run).toEqual(effects);
  });
});

describe('planEffects: dry-run', () => {
  const plan = planEffects([dm, timeout, ban, kase, log, report, queueItem, note], opts(mode('normal', true)));

  it('applies no external effect', () => {
    expect(plan.run.some((e) => ['notifyUser', 'timeoutMember', 'banMember'].includes(e.kind))).toBe(false);
    expect(plan.skipped.map((s) => [s.effect.kind, s.why])).toEqual([
      ['notifyUser', 'dry-run'],
      ['timeoutMember', 'dry-run'],
      ['banMember', 'dry-run'],
    ]);
  });

  it('creates no case: the case becomes a marked mod-log line with no number', () => {
    expect(plan.run.some((e) => e.kind === 'recordCase')).toBe(false);
    expect(plan.run[0]).toEqual({
      kind: 'sendModLog',
      idempotencyKey: 'i1:case:dry-run',
      reason: 'spam',
      guildId: g,
      channelId: modLog,
      text: `${DRY_RUN_MARKER} Timeout <@200> for 1h: spam`,
    });
  });

  it('posts staff messages with the marker, under a dry-run key', () => {
    const posts = plan.run.filter((e) => e.kind === 'sendModLog' || e.kind === 'postReportQueueItem');
    expect(posts).toHaveLength(3);
    for (const post of posts) {
      expect('text' in post && post.text.startsWith(`${DRY_RUN_MARKER} `)).toBe(true);
      expect(post.idempotencyKey.endsWith(':dry-run')).toBe(true);
    }
  });

  it('still records reports and notes', () => {
    expect(plan.run).toContainEqual(report);
    expect(plan.run).toContainEqual(note);
  });

  it('lets a kill-switch change and its case through unmarked', () => {
    const control = planEffects([killSwitch, killSwitchCase], opts(mode('normal', true)));
    expect(control.run).toEqual([killSwitch, killSwitchCase]);
  });

  it('does not make a later real run look already done', () => {
    const real = planEffects([kase], opts(mode('normal'), 'manual', (key) => key === 'i1:case:dry-run'));
    expect(real.run).toEqual([kase]);
    expect(idempotencyKeysOf(kase)).toEqual(['i1:case', 'i1:case:dry-run']);
  });
});

describe('planEffects: kill switch', () => {
  const everything = [dm, timeout, kase, log, report, queueItem, note];

  it('pause-automation skips every automated effect, alerts included', () => {
    const plan = planEffects(everything, opts(mode('pause-automation'), 'automated'));
    expect(plan.run).toEqual([]);
    expect(new Set(plan.skipped.map((s) => s.why))).toEqual(new Set(['automation-paused']));
  });

  it('pause-automation leaves manual moderation unchanged', () => {
    expect(planEffects(everything, opts(mode('pause-automation'), 'manual')).run).toEqual(everything);
  });

  it('full-stop skips manual and automated effects alike', () => {
    for (const origin of ['manual', 'automated'] as const) {
      const plan = planEffects(everything, opts(mode('full-stop'), origin));
      expect(plan.run).toEqual([]);
      expect(new Set(plan.skipped.map((s) => s.why))).toEqual(new Set(['full-stop']));
    }
  });

  it('full-stop still lets a moderator change the kill switch, with its case', () => {
    const plan = planEffects([killSwitch, killSwitchCase, log], opts(mode('full-stop')));
    expect(plan.run).toEqual([killSwitch, killSwitchCase]);
    expect(plan.skipped).toEqual([{ effect: log, why: 'full-stop' }]);
  });
});

describe('planEffects: idempotency', () => {
  it('does not repeat an effect replayed after a Gateway resume or interaction retry', () => {
    const applied = new Set<string>();
    const first = planEffects([timeout, kase, log], opts(mode('normal'), 'automated', (k) => applied.has(k)));
    for (const effect of first.run) applied.add(effect.idempotencyKey);
    const replay = planEffects([timeout, kase, log], opts(mode('normal'), 'automated', (k) => applied.has(k)));
    expect(first.run).toHaveLength(3);
    expect(replay.run).toEqual([]);
    expect(replay.skipped.map((s) => s.why)).toEqual(['duplicate', 'duplicate', 'duplicate']);
  });

  it('skips a key repeated in one batch', () => {
    const plan = planEffects([timeout, timeout], opts(mode('normal')));
    expect(plan.run).toEqual([timeout]);
    expect(plan.skipped).toEqual([{ effect: timeout, why: 'duplicate' }]);
  });

  it('applies a kill-switch change only once', () => {
    const plan = planEffects([killSwitch], opts(mode('full-stop'), 'manual', (k) => k === killSwitch.idempotencyKey));
    expect(plan.skipped).toEqual([{ effect: killSwitch, why: 'duplicate' }]);
  });
});
