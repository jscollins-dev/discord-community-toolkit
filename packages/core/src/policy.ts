import { isPunitive, type Effect } from './effects.js';

/**
 * off: normal.
 * pause-automation: automated punitive effects are skipped; manual moderator actions, cases and logs continue.
 * full-stop: nothing is applied.
 */
export type KillSwitchState = 'off' | 'pause-automation' | 'full-stop';

export interface ExecutionMode {
  readonly killSwitch: KillSwitchState;
  readonly dryRun: boolean;
}

/** automated: produced by automod or another rule. manual: a moderator ran a command. */
export type Origin = 'automated' | 'manual';

export type SkipReason = 'missing-reason' | 'full-stop' | 'automation-paused' | 'duplicate' | 'dry-run';

export interface Plan {
  readonly run: readonly Effect[];
  readonly skipped: readonly { readonly effect: Effect; readonly why: SkipReason }[];
}

export interface PlanOptions {
  readonly mode: ExecutionMode;
  readonly origin: Origin;
  /** True when this idempotency key was already applied (for example before a Gateway resume). */
  readonly isDone: (idempotencyKey: string) => boolean;
}

/** Decides which effects run. Pure: same input, same plan. */
export function planEffects(effects: readonly Effect[], opts: PlanOptions): Plan {
  const run: Effect[] = [];
  const skipped: { effect: Effect; why: SkipReason }[] = [];
  const seen = new Set<string>();

  for (const effect of effects) {
    const why = skipReason(effect, opts, seen);
    if (why) {
      skipped.push({ effect, why });
    } else {
      run.push(effect);
    }
    seen.add(effect.idempotencyKey);
  }
  return { run, skipped };
}

function skipReason(effect: Effect, opts: PlanOptions, seen: ReadonlySet<string>): SkipReason | undefined {
  if (effect.reason.trim() === '') return 'missing-reason';
  if (opts.mode.killSwitch === 'full-stop') return 'full-stop';
  if (opts.mode.killSwitch === 'pause-automation' && opts.origin === 'automated' && isPunitive(effect)) {
    return 'automation-paused';
  }
  if (seen.has(effect.idempotencyKey) || opts.isDone(effect.idempotencyKey)) return 'duplicate';
  if (opts.mode.dryRun) return 'dry-run';
  return undefined;
}
