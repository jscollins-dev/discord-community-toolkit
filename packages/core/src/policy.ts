import { effectClass, type Effect } from './effects.js';
import type { KillSwitchState } from './records.js';

export { KILL_SWITCH_STATES, type KillSwitchState } from './records.js';


export interface ExecutionMode {
  readonly killSwitch: KillSwitchState;
  readonly dryRun: boolean;
}

/** automated: produced by automod or another rule. manual: a moderator or member ran a command or pressed a button. */
export type Origin = 'automated' | 'manual';

export type SkipReason = 'missing-reason' | 'full-stop' | 'automation-paused' | 'duplicate' | 'dry-run';

export interface Plan {
  /** What the executor applies, in order. In dry-run, staff posts here carry the marker and a dry-run key. */
  readonly run: readonly Effect[];
  readonly skipped: readonly { readonly effect: Effect; readonly why: SkipReason }[];
}

export interface PlanOptions {
  readonly mode: ExecutionMode;
  readonly origin: Origin;
  /** True when this idempotency key was already applied (for example before a Gateway resume). */
  readonly isDone: (idempotencyKey: string) => boolean;
}

/** Prefix on every staff post made in dry-run. */
export const DRY_RUN_MARKER = '[DRY RUN]';

const DRY_RUN_KEY_SUFFIX = ':dry-run';

/**
 * Every key the planner may ask isDone about for this effect: its own, and its dry-run variant. Dry-run posts use
 * their own key, so turning dry-run off later does not make a real action look already applied.
 */
export function idempotencyKeysOf(effect: Effect): readonly string[] {
  return [effect.idempotencyKey, effect.idempotencyKey + DRY_RUN_KEY_SUFFIX];
}

/**
 * Decides which effects run. Pure: same input, same plan.
 *
 * 1. An effect without a reason is refused.
 * 2. Control effects (kill-switch changes and their case) always pass the kill switch and dry-run.
 * 3. full-stop skips everything else; pause-automation skips everything from automation.
 * 4. Dry-run skips external effects, marks staff posts, keeps report and note records, and turns a case into a
 *    marked mod-log line with no number (no case is created).
 * 5. A key already applied, or repeated in the batch, is skipped.
 */
export function planEffects(effects: readonly Effect[], opts: PlanOptions): Plan {
  const run: Effect[] = [];
  const skipped: { effect: Effect; why: SkipReason }[] = [];
  const seen = new Set<string>();

  for (const effect of effects) {
    const result = decide(effect, opts, seen);
    if (typeof result === 'string') {
      skipped.push({ effect, why: result });
    } else {
      run.push(result);
    }
    seen.add(effect.idempotencyKey);
  }
  return { run, skipped };
}

function decide(effect: Effect, opts: PlanOptions, seen: ReadonlySet<string>): Effect | SkipReason {
  if (effect.reason.trim() === '') return 'missing-reason';
  const control = effectClass(effect) === 'control';
  if (!control) {
    if (opts.mode.killSwitch === 'full-stop') return 'full-stop';
    if (opts.mode.killSwitch === 'pause-automation' && opts.origin === 'automated') return 'automation-paused';
  }
  const planned = opts.mode.dryRun && !control ? dryRunVersion(effect) : effect;
  if (!planned) return 'dry-run';
  if (seen.has(effect.idempotencyKey) || opts.isDone(planned.idempotencyKey)) return 'duplicate';
  return planned;
}

/** The effect as it runs in dry-run, or undefined when it does not run at all. */
function dryRunVersion(effect: Effect): Effect | undefined {
  const key = effect.idempotencyKey + DRY_RUN_KEY_SUFFIX;
  switch (effectClass(effect)) {
    case 'external':
      return undefined;
    case 'control':
      return effect;
    case 'staff-post':
      if (effect.kind === 'sendModLog' || effect.kind === 'postReportQueueItem' || effect.kind === 'updateReportQueueItem') {
        return { ...effect, idempotencyKey: key, text: `${DRY_RUN_MARKER} ${effect.text}` };
      }
      return undefined;
    case 'record':
      if (effect.kind === 'recordCase') {
        return {
          kind: 'sendModLog',
          idempotencyKey: key,
          reason: effect.reason,
          guildId: effect.case.guildId,
          channelId: effect.modLog.channelId,
          text: `${DRY_RUN_MARKER} ${effect.modLog.summary}`,
        };
      }
      return effect;
  }
}
