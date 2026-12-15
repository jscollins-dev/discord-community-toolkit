import { describe, expect, it } from 'vitest';
import type { Effect, EffectOf } from './effects.js';
import { DRY_RUN_KEY_PREFIX, DRY_RUN_MARKER, planEffects, type ExecutionMode, type PlanOptions } from './policy.js';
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
  channelId: null,
  messageLink: null,
  expiresAt: null,
  metadata: {},
});

const dm: Effect = { kind: 'notifyUser', idempotencyKey: 'i1:dm', reason: 'spam', guildId: g, userId: target, text: 'You were timed out.' };
const timeout: Effect = { kind: 'timeoutMember', idempotencyKey: 'i1:timeout', reason: 'spam', guildId: g, userId: target, durationMs: 60_000 };
const kase: EffectOf<'recordCase'> = {
  kind: 'recordCase',
  idempotencyKey: 'i1:case',
  reason: 'spam',
  dependsOn: 'i1:timeout',
  case: caseFields('timeout'),
  modLog: { channelId: modLog, summary: 'Timeout <@200> for 1h: spam' },
  dmKey: 'i1:dm',
};
const log: Effect = { kind: 'sendModLog', idempotencyKey: 'a1:log', reason: 'raid signal', guildId: g, channelId: modLog, text: 'alert' };
const report: Effect = {
  kind: 'submitReport',
  idempotencyKey: 'r1:report',
  reason: 'fake giveaway',
  report: { reportId: 'r1', guildId: g, reporterId: mod, reportedUserId: target, messageLink: null },
  policy: { cooldownSeconds: 300, duplicateWindowSeconds: 3600 },
};
const queueItem: Effect = {
  kind: 'postReportQueueItem',
  idempotencyKey: 'r1:queue',
  reason: 'fake giveaway',
  dependsOn: 'r1:report',
  guildId: g,
  channelId: queue,
  reportId: 'r1',
  text: 'Report r1',
};
const claim: Effect = { kind: 'transitionReport', idempotencyKey: 'c1', reason: 'claimed', guildId: g, reportId: 'r1', from: ['open'], to: 'claimed', actorId: mod };
const note: Effect = { kind: 'addCaseNote', idempotencyKey: 'n1', reason: 'Checked the link.', guildId: g, caseNumber: 1, authorId: mod };
const escalate: Effect = {
  kind: 'escalateReport',
  idempotencyKey: 'e1',
  reason: 'repeat scams',
  guildId: g,
  reportId: 'r1',
  from: ['open', 'claimed'],
  case: caseFields('report-escalation'),
  modLog: { channelId: modLog, summary: 'Report r1 escalated' },
};
const mute: Effect = {
  kind: 'muteReportIntake',
  idempotencyKey: 'm1',
  reason: 'report spam',
  guildId: g,
  userId: target,
  muted: true,
  actorId: mod,
  modLog: { channelId: modLog, summary: 'Report intake muted for <@200>' },
};
const setKillSwitch = (state: EffectOf<'setKillSwitch'>['state'], key = 'k1'): EffectOf<'setKillSwitch'> => ({
  kind: 'setKillSwitch',
  idempotencyKey: `${key}:set`,
  reason: 'reviewed',
  guildId: g,
  from: state === 'normal' ? 'full-stop' : 'normal',
  state,
  configured: 'normal',
  actorId: mod,
});
const killSwitchCase = (key = 'k1'): EffectOf<'recordCase'> => ({
  kind: 'recordCase',
  idempotencyKey: `${key}:case`,
  reason: 'reviewed',
  dependsOn: `${key}:set`,
  case: caseFields('killswitch'),
  modLog: { channelId: modLog, summary: 'Kill switch changed' },
});

const mode = (killSwitch: ExecutionMode['killSwitch'], dryRun = false): ExecutionMode => ({ killSwitch, dryRun });
const opts = (m: ExecutionMode, origin: PlanOptions['origin'] = 'manual', isDone?: PlanOptions['isDone']): PlanOptions => ({
  mode: m,
  origin,
  ...(isDone ? { isDone } : {}),
});
const whys = (plan: ReturnType<typeof planEffects>) => plan.skipped.map((s) => [s.effect.idempotencyKey, s.why]);

describe('planEffects: reasons and keys', () => {
  it('refuses an effect without a reason, whatever its class', () => {
    for (const effect of [timeout, kase, log, report, note, setKillSwitch('normal')]) {
      const plan = planEffects([{ ...effect, reason: '  ' }], opts(mode('normal')));
      expect(plan.run).toEqual([]);
      expect(plan.skipped[0]?.why, effect.kind).toBe('missing-reason');
    }
  });

  it('refuses a blank key or one in the dry-run namespace', () => {
    const plan = planEffects([{ ...log, idempotencyKey: ' ' }, { ...log, idempotencyKey: `${DRY_RUN_KEY_PREFIX}x` }], opts(mode('normal')));
    expect(plan.skipped.map((s) => s.why)).toEqual(['invalid-key', 'invalid-key']);
  });
});

describe('planEffects: normal', () => {
  it('runs everything, in order', () => {
    const effects = [dm, timeout, kase, log, report, queueItem, claim, note, escalate, mute];
    expect(planEffects(effects, opts(mode('normal'))).run).toEqual(effects);
  });

  it('skips an effect whose dependency was skipped', () => {
    const plan = planEffects([{ ...timeout, reason: '' }, kase], opts(mode('normal')));
    expect(whys(plan)).toEqual([
      ['i1:timeout', 'missing-reason'],
      ['i1:case', 'dependency-skipped'],
    ]);
  });

  it('never lets a DM gate anything', () => {
    const afterDm: Effect = { ...log, dependsOn: 'i1:dm' };
    const plan = planEffects([{ ...dm, reason: '' }, afterDm], opts(mode('normal')));
    expect(plan.run).toEqual([log]);
  });
});

describe('planEffects: dry-run', () => {
  const plan = planEffects([dm, timeout, kase, log, report, queueItem, claim, note, escalate, mute], opts(mode('normal', true)));

  it('applies no external effect', () => {
    expect(whys(plan)).toEqual([
      ['i1:dm', 'dry-run'],
      ['i1:timeout', 'dry-run'],
    ]);
  });

  it('creates no case, escalation or mute: each becomes a marked mod-log line with no number', () => {
    expect(plan.run.some((e) => ['recordCase', 'escalateReport', 'muteReportIntake'].includes(e.kind))).toBe(false);
    expect(plan.run[0]).toEqual({
      kind: 'sendModLog',
      idempotencyKey: `${DRY_RUN_KEY_PREFIX}i1:case`,
      reason: 'spam',
      guildId: g,
      channelId: modLog,
      text: `${DRY_RUN_MARKER} Timeout <@200> for 1h: spam`,
    });
    const lines = plan.run.filter((e) => e.kind === 'sendModLog').map((e) => e.idempotencyKey);
    expect(lines).toEqual([`${DRY_RUN_KEY_PREFIX}i1:case`, `${DRY_RUN_KEY_PREFIX}a1:log`, `${DRY_RUN_KEY_PREFIX}e1`, `${DRY_RUN_KEY_PREFIX}m1`]);
  });

  it('marks every staff post and puts it in the dry-run key namespace', () => {
    for (const post of plan.run.filter((e) => e.kind === 'sendModLog' || e.kind === 'postReportQueueItem')) {
      expect('text' in post && post.text.startsWith(`${DRY_RUN_MARKER} `)).toBe(true);
      expect(post.idempotencyKey.startsWith(DRY_RUN_KEY_PREFIX)).toBe(true);
    }
  });

  it('keeps report intake, staff moves and notes live, so the report stays actionable', () => {
    expect(plan.run).toContainEqual(report);
    expect(plan.run).toContainEqual(claim);
    expect(plan.run).toContainEqual(note);
  });

  it('lets a kill-switch change and its case through unmarked', () => {
    const control = planEffects([setKillSwitch('pause-automation'), killSwitchCase()], opts(mode('normal', true)));
    expect(control.run).toEqual([setKillSwitch('pause-automation'), killSwitchCase()]);
  });

  it('does not treat a killswitch case without its change as control', () => {
    const { dependsOn: _, ...loose } = killSwitchCase();
    void _;
    const plan = planEffects([loose as Effect], opts(mode('normal', true)));
    expect(plan.run[0]?.kind).toBe('sendModLog');
  });
});

describe('planEffects: kill switch', () => {
  const everything = [dm, timeout, kase, log, report, queueItem, claim, note];

  it('pause-automation skips every automated effect, alerts and kill-switch changes included', () => {
    const plan = planEffects([...everything, setKillSwitch('normal'), killSwitchCase()], opts(mode('pause-automation'), 'automated'));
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

  it('full-stop lets only a moderator resume to normal, with its case', () => {
    const plan = planEffects([setKillSwitch('normal'), killSwitchCase(), log], opts(mode('full-stop')));
    expect(plan.run).toEqual([setKillSwitch('normal'), killSwitchCase()]);
    expect(whys(plan)).toEqual([['a1:log', 'full-stop']]);
  });

  it('full-stop refuses a move to pause-automation, an automated resume, and a killswitch case on its own', () => {
    expect(whys(planEffects([setKillSwitch('pause-automation'), killSwitchCase()], opts(mode('full-stop'))))).toEqual([
      ['k1:set', 'full-stop'],
      ['k1:case', 'full-stop'],
    ]);
    expect(planEffects([setKillSwitch('normal')], opts(mode('full-stop'), 'automated')).run).toEqual([]);
    const { dependsOn: _, ...loose } = killSwitchCase();
    void _;
    expect(planEffects([loose as Effect], opts(mode('full-stop'))).skipped[0]?.why).toBe('full-stop');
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
    expect(replay.skipped.map((s) => s.why)).toEqual(['duplicate', 'dependency-skipped', 'duplicate']);
  });

  it('dedupes on execution keys: a skipped effect does not reserve its key', () => {
    const plan = planEffects([{ ...log, reason: '' }, log, log], opts(mode('normal')));
    expect(plan.run).toEqual([log]);
    expect(plan.skipped.map((s) => s.why)).toEqual(['missing-reason', 'duplicate']);
  });

  it('keeps dry-run rewrites apart from handler keys', () => {
    const plan = planEffects([log, { ...log, idempotencyKey: `${DRY_RUN_KEY_PREFIX}a1:log` }], opts(mode('normal', true)));
    expect(plan.run).toHaveLength(1);
    expect(plan.skipped[0]?.why).toBe('invalid-key');
  });
});

describe('planEffects: dry-run gating', () => {
  it('keeps a marked queue post gated on its live submitReport', () => {
    const plan = planEffects([report, queueItem], opts(mode('normal', true)));
    expect(plan.run[1]).toMatchObject({ kind: 'postReportQueueItem', idempotencyKey: `${DRY_RUN_KEY_PREFIX}r1:queue`, dependsOn: 'r1:report' });
  });

  it('keeps a marked queue edit gated on its live claim', () => {
    const edit: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'c1:queue', dependsOn: 'c1' };
    const plan = planEffects([claim, edit], opts(mode('normal', true)));
    expect(plan.run[1]).toMatchObject({ idempotencyKey: `${DRY_RUN_KEY_PREFIX}c1:queue`, dependsOn: 'c1' });
  });

  it('shows linked staff posts together, the second gated on the first\'s dry-run key', () => {
    const follow: Effect = { ...log, idempotencyKey: 'a1:follow', text: 'details', dependsOn: 'a1:log' };
    const plan = planEffects([log, follow], opts(mode('normal', true)));
    expect(plan.run.map((e) => [e.idempotencyKey, e.dependsOn])).toEqual([
      [`${DRY_RUN_KEY_PREFIX}a1:log`, undefined],
      [`${DRY_RUN_KEY_PREFIX}a1:follow`, `${DRY_RUN_KEY_PREFIX}a1:log`],
    ]);
  });

  it('shows a mod-log post that depends on a simulated case, gated on the case\'s line', () => {
    const follow: Effect = { ...log, idempotencyKey: 'i1:follow', dependsOn: 'i1:case' };
    const plan = planEffects([timeout, kase, follow], opts(mode('normal', true)));
    expect(plan.run.map((e) => [e.idempotencyKey, e.dependsOn])).toEqual([
      [`${DRY_RUN_KEY_PREFIX}i1:case`, undefined],
      [`${DRY_RUN_KEY_PREFIX}i1:follow`, `${DRY_RUN_KEY_PREFIX}i1:case`],
    ]);
  });

  it('drops a queue edit downstream of a simulated escalation, through linked mod-log posts', () => {
    const first: Effect = { ...log, idempotencyKey: 'e1:log1', dependsOn: 'e1' };
    const second: Effect = { ...log, idempotencyKey: 'e1:log2', dependsOn: 'e1:log1' };
    const edit: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'e1:queue', dependsOn: 'e1:log2' };
    const plan = planEffects([escalate, first, second, edit], opts(mode('normal', true)));
    expect(plan.run.map((e) => [e.idempotencyKey, e.dependsOn])).toEqual([
      [`${DRY_RUN_KEY_PREFIX}e1`, undefined],
      [`${DRY_RUN_KEY_PREFIX}e1:log1`, `${DRY_RUN_KEY_PREFIX}e1`],
      [`${DRY_RUN_KEY_PREFIX}e1:log2`, `${DRY_RUN_KEY_PREFIX}e1:log1`],
    ]);
    expect(whys(plan)).toEqual([['e1:queue', 'dry-run']]);
    // Live, the same chain runs in full.
    expect(planEffects([escalate, first, second, edit], opts(mode('normal'))).run).toHaveLength(4);
  });

  it('also drops a queue edit that depends on a dropped queue edit', () => {
    const first: Effect = { ...log, idempotencyKey: 'e1:log1', dependsOn: 'e1' };
    const editA: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'e1:queueA', dependsOn: 'e1:log1' };
    const editB: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'e1:queueB', dependsOn: 'e1:queueA' };
    const plan = planEffects([escalate, first, editA, editB], opts(mode('normal', true)));
    expect(plan.run.map((e) => e.idempotencyKey)).toEqual([`${DRY_RUN_KEY_PREFIX}e1`, `${DRY_RUN_KEY_PREFIX}e1:log1`]);
    expect(whys(plan)).toEqual([
      ['e1:queueA', 'dry-run'],
      ['e1:queueB', 'dry-run'],
    ]);
    expect(planEffects([escalate, first, editA, editB], opts(mode('normal'))).run).toHaveLength(4);
  });

  it('never runs a kill-switch change whose prerequisite was suppressed or skipped', () => {
    const first: Effect = { ...log, idempotencyKey: 'e1:log1', dependsOn: 'e1' };
    const edit: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'e1:queue', dependsOn: 'e1:log1' };
    const change: Effect = { ...setKillSwitch('pause-automation', 'k9'), dependsOn: 'e1:queue' };
    const plan = planEffects([escalate, first, edit, change], opts(mode('normal', true)));
    expect(plan.run.map((e) => e.idempotencyKey)).toEqual([`${DRY_RUN_KEY_PREFIX}e1`, `${DRY_RUN_KEY_PREFIX}e1:log1`]);
    expect(whys(plan)).toEqual([
      ['e1:queue', 'dry-run'],
      ['k9:set', 'dry-run'],
    ]);
    const afterExternal: Effect = { ...setKillSwitch('pause-automation', 'k8'), dependsOn: 'i1:timeout' };
    expect(whys(planEffects([timeout, afterExternal], opts(mode('normal', true))))).toEqual([
      ['i1:timeout', 'dry-run'],
      ['k8:set', 'dry-run'],
    ]);
    expect(planEffects([escalate, first, edit, change], opts(mode('normal'))).run).toHaveLength(4);
  });

  it('drops a queue edit whose escalation was simulated', () => {
    const edit: Effect = { ...queueItem, kind: 'updateReportQueueItem', idempotencyKey: 'e1:queue', dependsOn: 'e1' };
    const plan = planEffects([escalate, edit], opts(mode('normal', true)));
    expect(plan.run.map((e) => e.idempotencyKey)).toEqual([`${DRY_RUN_KEY_PREFIX}e1`]);
    expect(whys(plan)).toEqual([['e1:queue', 'dry-run']]);
  });

  it('shows one line for a mute without its own line and its note case', () => {
    const { modLog: _, ...quiet } = mute as EffectOf<'muteReportIntake'>;
    void _;
    const noteCase: Effect = {
      kind: 'recordCase',
      idempotencyKey: 'm1:case',
      reason: 'report spam',
      dependsOn: 'm1',
      case: caseFields('note'),
      modLog: { channelId: modLog, summary: 'Report intake muted for <@200>' },
    };
    const dry = planEffects([quiet as Effect, noteCase], opts(mode('normal', true)));
    expect(dry.run).toHaveLength(1);
    expect(dry.run[0]).toMatchObject({ kind: 'sendModLog', idempotencyKey: `${DRY_RUN_KEY_PREFIX}m1:case` });
    const live = planEffects([quiet as Effect, noteCase], opts(mode('normal')));
    expect(live.run).toEqual([quiet, noteCase]);
  });
});
