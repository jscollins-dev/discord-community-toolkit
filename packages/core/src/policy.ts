import { effectClass, type Effect, type ModLogLine } from './effects.js';
import type { Snowflake } from './events.js';
import type { BoostPeriodResult, DmStatus, KillSwitchResult, KillSwitchState, ReportIntakeResult, TransitionResult } from './records.js';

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
 * 4. Dry-run skips external effects (a channel message with a dryRunLog becomes that marked mod-log line instead) and
 *    marks staff posts. A dependent gates on its dependency's execution key
 *    (the dry-run key when that was rewritten); a report queue post or edit downstream of a simulated record,
 *    directly or through a chain, is dropped. Notes, report intake, staff moves on reports and boost
 *    periods stay live. Cases, escalations and intake mutes become a marked mod-log line, so no case or mute exists. A
 *    kill-switch change and its case are not rewritten.
 * 5. Duplicates are found on execution keys: a key already accepted in the batch, or isDone.
 */
export function planEffects(effects: readonly Effect[], opts: PlanOptions): Plan {
  const run: Effect[] = [];
  const skipped: { effect: Effect; why: SkipReason }[] = [];
  const state: BatchState = { byKey: new Map(), accepted: new Map(), skippedWhy: new Map(), executionKeys: new Set(), suppressed: new Set() };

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
  /**
   * A case, escalation or mute that dry-run turned into a mod-log line instead of writing it, or an effect that
   * depends on one, directly or through a chain of dependencies.
   */
  readonly overSimulatedRecord: boolean;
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
  /** Effects skipped in dry-run because they sit over a simulated record. They keep that flag for their dependents. */
  readonly suppressed: Set<string>;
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
  if (opts.mode.dryRun) {
    // Checked before the kill-switch exemption: anything depending on a suppressed effect is suppressed too (queue
    // edit B after queue edit A), and a kill-switch change, which runs live in dry-run, never runs once its
    // prerequisite was skipped.
    const prerequisiteGone =
      dependencyGates && effect.dependsOn !== undefined && (state.suppressed.has(effect.dependsOn) || (killSwitchChange && !dependency));
    // A queue post or edit over a simulated record (an escalation that became a "[DRY RUN]" line) would show a
    // state the report never reached: the record's own line describes it.
    const queueOverSimulated =
      dependencyGates && dependency?.overSimulatedRecord === true && (effect.kind === 'postReportQueueItem' || effect.kind === 'updateReportQueueItem');
    if (prerequisiteGone || queueOverSimulated) {
      state.suppressed.add(key);
      return 'dry-run';
    }
    if (!killSwitchChange) planned = dryRunVersion(effect);
  }
  if (!planned) return 'dry-run';
  const rewritten = planned !== effect;
  // Gate on the dependency as it actually runs: its own key when live, its dry-run key when rewritten, so linked
  // previews appear together. Drop the gate when the dependency was skipped by dry-run or is a DM.
  if (planned.dependsOn !== undefined) {
    if (!dependencyGates || !dependency) planned = withoutDependency(planned);
    else if (dependency.effect.idempotencyKey !== planned.dependsOn) planned = { ...planned, dependsOn: dependency.effect.idempotencyKey };
  }

  if (state.executionKeys.has(planned.idempotencyKey) || opts.isDone?.(planned.idempotencyKey)) return 'duplicate';
  const simulatedRecord = rewritten && effectClass(effect) === 'record';
  // Downstream of a simulated record, however far: a queue edit after "escalation -> log -> log" is still about it.
  const overSimulatedRecord = simulatedRecord || (dependencyGates && dependency?.overSimulatedRecord === true);
  return { effect: planned, rewritten, overSimulatedRecord, killSwitchChange, resume };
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
    // Keeps the gate: a booster thank-you's preview shows only if the live period write it depends on applies.
    ...(effect.dependsOn !== undefined ? { dependsOn: effect.dependsOn } : {}),
  });
  switch (effect.kind) {
    case 'sendModLog':
    case 'postReportQueueItem':
    case 'updateReportQueueItem':
      return { ...effect, idempotencyKey: key, text: `${DRY_RUN_MARKER} ${effect.text}` };
    case 'recordCase':
      return line(effect.case.guildId, effect.modLog);
    case 'escalateReport':
      return line(effect.guildId, effect.modLog);
    case 'sendChannelMessage':
      return effect.dryRunLog ? line(effect.guildId, effect.dryRunLog) : undefined;
    case 'muteReportIntake':
      // Without its own line (its note case reports it), a simulated mute shows nothing; the case's line does.
      return effect.modLog ? line(effect.guildId, effect.modLog) : undefined;
    case 'addCaseNote':
    case 'submitReport':
    case 'transitionReport':
    case 'setKillSwitch':
    case 'startBoostPeriod':
    case 'endBoostPeriod':
    case 'reopenBoostPeriod':
      return effect;
    default:
      return effectClass(effect) === 'external' ? undefined : effect;
  }
}

/** What happened to one effect when a batch was executed. */
export type EffectStatus =
  /** Applied. Effects that depend on it may run. */
  | 'applied'
  /**
   * The store declined it (report cooldown, mute, fold, a staff move or kill-switch change that lost a race, a boost
   * period already open or already closed). Dependents skip.
   */
  | 'refused'
  | 'failed'
  /** Skipped by the planner, or by the executor because its dependency was not applied. */
  | 'skipped'
  /** Its key was already claimed: a replay. */
  | 'duplicate';

export type OutcomeDetail =
  | { readonly caseNumber: number; readonly dm?: DmStatus }
  | ReportIntakeResult
  | TransitionResult
  | KillSwitchResult
  | BoostPeriodResult
  /** An unlock with no open toolkit lock on the channel to undo. */
  | { readonly result: 'not-locked'; readonly priorUnknown?: true }
  | { readonly result: 'thread'; readonly parentId?: Snowflake };

export interface EffectOutcome {
  /** The effect as executed (after any dry-run rewrite), or as given when skipped. */
  readonly effect: Effect;
  readonly status: EffectStatus;
  readonly why?: SkipReason;
  readonly detail?: OutcomeDetail;
  /** Warnings about an applied action that whoever ran the command must see, also when no mod-log line gets out. */
  readonly notes?: readonly string[];
  /**
   * For status 'duplicate': the earlier run of this key was applied. Effects that depend on it may run (their own
   * keys stop them repeating), so a record lost after its action succeeded is written on replay.
   */
  readonly alreadyApplied?: boolean;
  /**
   * With status 'applied', a problem after the action itself succeeded (its completion record or its mod-log post
   * failed). The action happened: dependents still run.
   */
  readonly error?: unknown;
}
