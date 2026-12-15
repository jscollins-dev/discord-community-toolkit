import { effectClass, type Effect, type ModLogLine } from './effects.js';
import type { DmStatus, KillSwitchState, ReportIntakeResult, TransitionResult } from './records.js';

export { KILL_SWITCH_STATES, type KillSwitchState } from './records.js';

export interface ExecutionMode {
  readonly killSwitch: KillSwitchState;
  readonly dryRun: boolean;
}

/** automated: produced by automod or another rule. manual: a moderator or member ran a command or pressed a button. */
export type Origin = 'automated' | 'manual';

export type SkipReason =
  | 'missing-reason'
  | 'invalid-key'
  | 'full-stop'
  | 'automation-paused'
  | 'dependency-skipped'
  | 'duplicate'
  | 'dry-run';

export interface Plan {
  /** What the executor applies, in order. In dry-run, rewritten effects carry the marker and a dry-run key. */
  readonly run: readonly Effect[];
  readonly skipped: readonly { readonly effect: Effect; readonly why: SkipReason }[];
}

export interface PlanOptions {
  readonly mode: ExecutionMode;
  readonly origin: Origin;
  /**
   * Optional preview check: true when this execution key was already applied. The executor does not rely on it;
   * it claims each key atomically in the Store.
   */
  readonly isDone?: (idempotencyKey: string) => boolean;
}

/** Prefix on every staff post made in dry-run. */
export const DRY_RUN_MARKER = '[DRY RUN]';

/** Execution keys of dry-run rewrites. Handler keys may not start with it, so the two can never collide. */
export const DRY_RUN_KEY_PREFIX = 'dry-run:';

/**
 * Decides which effects run. Pure: same input, same plan.
 *
 * 1. An effect without a reason, or with a blank or reserved key, is refused.
 * 2. An effect whose dependsOn was skipped (other than by dry-run) is skipped. A notifyUser gates nothing.
 * 3. full-stop skips everything except a moderator's setKillSwitch to normal and the killswitch case that
 *    depends on it. pause-automation skips everything from automation, kill-switch changes included.
 * 4. Dry-run skips external effects and marks staff posts. Notes, report intake and staff moves on reports stay
 *    live. Cases, escalations and intake mutes become a marked mod-log line, so no case or mute exists. A
 *    kill-switch change and its case are not rewritten.
 * 5. Duplicates are found on execution keys: a key already accepted in the batch, or isDone.
 */
export function planEffects(effects: readonly Effect[], opts: PlanOptions): Plan {
  const run: Effect[] = [];
  const skipped: { effect: Effect; why: SkipReason }[] = [];
  const state: BatchState = { byKey: new Map(), accepted: new Map(), skippedWhy: new Map(), executionKeys: new Set() };

  for (const effect of effects) {
    const result = decide(effect, opts, state);
    if (!state.byKey.has(effect.idempotencyKey)) state.byKey.set(effect.idempotencyKey, effect);
    if (typeof result === 'string') {
      skipped.push({ effect, why: result });
      if (!state.accepted.has(effect.idempotencyKey) && !state.skippedWhy.has(effect.idempotencyKey)) {
        state.skippedWhy.set(effect.idempotencyKey, result);
      }
    } else {
      run.push(result.effect);
      state.executionKeys.add(result.effect.idempotencyKey);
      if (!state.accepted.has(effect.idempotencyKey)) state.accepted.set(effect.idempotencyKey, result);
    }
  }
  return { run, skipped };
}

interface Accepted {
  readonly effect: Effect;
  /** True when dry-run turned the input into something else. */
  readonly rewritten: boolean;
  /** A kill-switch change, or the killswitch case of one: passes dry-run unchanged. */
  readonly killSwitchChange: boolean;
  /** A moderator's resume to normal, or its case: the only effects that pass full-stop. */
  readonly resume: boolean;
}

interface BatchState {
  readonly byKey: Map<string, Effect>;
  readonly accepted: Map<string, Accepted>;
  readonly skippedWhy: Map<string, SkipReason>;
  readonly executionKeys: Set<string>;
}

function decide(effect: Effect, opts: PlanOptions, state: BatchState): Accepted | SkipReason {
  if (effect.reason.trim() === '') return 'missing-reason';
  const key = effect.idempotencyKey;
  if (key.trim() === '' || key.startsWith(DRY_RUN_KEY_PREFIX)) return 'invalid-key';

  // Dependencies
  let dependency: Accepted | undefined;
  let dependencyGates = false;
  if (effect.dependsOn !== undefined) {
    const target = state.byKey.get(effect.dependsOn);
    dependency = state.accepted.get(effect.dependsOn);
    dependencyGates = target?.kind !== 'notifyUser';
  }
  const dependencyMissing =
    effect.dependsOn !== undefined && dependencyGates && !dependency && state.skippedWhy.get(effect.dependsOn) !== 'dry-run';

  // Kill switch
  const manual = opts.origin === 'manual';
  const isKillSwitchCase = effect.kind === 'recordCase' && effect.case.type === 'killswitch' && dependency?.effect.kind === 'setKillSwitch';
  const killSwitchChange = effect.kind === 'setKillSwitch' || isKillSwitchCase;
  const resume = manual && ((effect.kind === 'setKillSwitch' && effect.state === 'normal') || (isKillSwitchCase && dependency?.resume === true));
  if (opts.mode.killSwitch === 'full-stop' && !resume) return 'full-stop';
  if (opts.mode.killSwitch === 'pause-automation' && !manual) return 'automation-paused';
  if (dependencyMissing) return 'dependency-skipped';

  // Dry-run
  let planned: Effect | undefined = effect;
  if (opts.mode.dryRun && !killSwitchChange) planned = dryRunVersion(effect);
  if (!planned) return 'dry-run';
  const rewritten = planned !== effect;
  // A dependency that was rewritten or skipped by dry-run has no live outcome to wait for.
  if (planned.dependsOn !== undefined && (rewritten || !dependencyGates || !dependency || dependency.rewritten)) {
    planned = withoutDependency(planned);
  }

  if (state.executionKeys.has(planned.idempotencyKey) || opts.isDone?.(planned.idempotencyKey)) return 'duplicate';
  return { effect: planned, rewritten, killSwitchChange, resume };
}

function withoutDependency(effect: Effect): Effect {
  const { dependsOn, ...rest } = effect;
  void dependsOn;
  return rest as Effect;
}

/** The effect as it runs in dry-run, or undefined when it does not run at all. */
function dryRunVersion(effect: Effect): Effect | undefined {
  const key = DRY_RUN_KEY_PREFIX + effect.idempotencyKey;
  const line = (guildId: string, modLog: ModLogLine): Effect => ({
    kind: 'sendModLog',
    idempotencyKey: key,
    reason: effect.reason,
    guildId,
    channelId: modLog.channelId,
    text: `${DRY_RUN_MARKER} ${modLog.summary}`,
  });
  switch (effect.kind) {
    case 'sendModLog':
    case 'postReportQueueItem':
    case 'updateReportQueueItem':
      return withoutDependency({ ...effect, idempotencyKey: key, text: `${DRY_RUN_MARKER} ${effect.text}` });
    case 'recordCase':
      return line(effect.case.guildId, effect.modLog);
    case 'escalateReport':
    case 'muteReportIntake':
      return line(effect.guildId, effect.modLog);
    case 'addCaseNote':
    case 'submitReport':
    case 'transitionReport':
    case 'setKillSwitch':
      return effect;
    default:
      return effectClass(effect) === 'external' ? undefined : effect;
  }
}

/** What happened to one effect when a batch was executed. */
export type EffectStatus =
  /** Applied. Effects that depend on it may run. */
  | 'applied'
  /** The store declined it (report cooldown, mute, fold, or a staff move that lost a race). Dependents skip. */
  | 'refused'
  | 'failed'
  /** Skipped by the planner, or by the executor because its dependency was not applied. */
  | 'skipped'
  /** Its key was already claimed: a replay. */
  | 'duplicate';

export type OutcomeDetail =
  | { readonly caseNumber: number; readonly dm?: DmStatus }
  | ReportIntakeResult
  | TransitionResult;

export interface EffectOutcome {
  /** The effect as executed (after any dry-run rewrite), or as given when skipped. */
  readonly effect: Effect;
  readonly status: EffectStatus;
  readonly why?: SkipReason;
  readonly detail?: OutcomeDetail;
  readonly error?: unknown;
}
