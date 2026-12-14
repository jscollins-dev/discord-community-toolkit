import { describe, expect, it } from 'vitest';
import type { Effect } from './effects.js';
import { planEffects, type ExecutionMode } from './policy.js';

const timeout: Effect = { kind: 'timeoutMember', idempotencyKey: 't1', reason: 'spam', guildId: 'g', userId: 'u', durationMs: 60_000 };
const kase: Effect = { kind: 'createCase', idempotencyKey: 'c1', reason: 'spam', guildId: 'g', targetUserId: 'u', moderatorId: null, action: 'automod' };
const normal: ExecutionMode = { killSwitch: 'off', dryRun: false };
const never = () => false;

describe('planEffects', () => {
  it('runs everything when nothing blocks it', () => {
    const plan = planEffects([timeout, kase], { mode: normal, origin: 'automated', isDone: never });
    expect(plan.run).toEqual([timeout, kase]);
  });

  it('pause-automation skips automated punitive effects but keeps the case', () => {
    const plan = planEffects([timeout, kase], { mode: { killSwitch: 'pause-automation', dryRun: false }, origin: 'automated', isDone: never });
    expect(plan.run).toEqual([kase]);
    expect(plan.skipped).toEqual([{ effect: timeout, why: 'automation-paused' }]);
  });

  it('pause-automation still lets a moderator act', () => {
    const plan = planEffects([timeout], { mode: { killSwitch: 'pause-automation', dryRun: false }, origin: 'manual', isDone: never });
    expect(plan.run).toEqual([timeout]);
  });

  it('full-stop applies nothing', () => {
    const plan = planEffects([timeout, kase], { mode: { killSwitch: 'full-stop', dryRun: false }, origin: 'manual', isDone: never });
    expect(plan.run).toEqual([]);
    expect(plan.skipped.map((s) => s.why)).toEqual(['full-stop', 'full-stop']);
  });

  it('dry-run plans but applies nothing', () => {
    const plan = planEffects([timeout], { mode: { killSwitch: 'off', dryRun: true }, origin: 'manual', isDone: never });
    expect(plan.skipped).toEqual([{ effect: timeout, why: 'dry-run' }]);
  });

  it('skips keys already applied and repeats within one batch', () => {
    const plan = planEffects([timeout, timeout, kase], { mode: normal, origin: 'automated', isDone: (k) => k === 'c1' });
    expect(plan.run).toEqual([timeout]);
    expect(plan.skipped.map((s) => s.why)).toEqual(['duplicate', 'duplicate']);
  });

  it('refuses effects without a reason', () => {
    const plan = planEffects([{ ...timeout, reason: '  ' }], { mode: normal, origin: 'manual', isDone: never });
    expect(plan.skipped[0]?.why).toBe('missing-reason');
  });
});
