import {
  effectClass,
  planEffects,
  type DiscordPort,
  type DmStatus,
  type Effect,
  type EffectOutcome,
  type EffectStatus,
  type ExecutionMode,
  type Origin,
  type Plan,
  type Store,
} from '@dctk/core';

export interface ExecutionResult extends Plan {
  /** One entry per effect, planned or not, in input order for skipped ones and run order for the rest. */
  readonly outcomes: readonly EffectOutcome[];
  readonly failed: readonly { readonly effect: Effect; readonly error: unknown }[];
}

export interface Executor {
  execute(effects: readonly Effect[], origin: Origin): Promise<ExecutionResult>;
}

export interface ExecutorDeps {
  readonly discord: DiscordPort;
  readonly store: Store;
  /** Read fresh on every batch so a kill-switch change applies to the very next event. */
  readonly mode: () => Promise<ExecutionMode>;
  /** Waits between attempts to record an effect's outcome after it ran. Default: 3 attempts, 100 ms then 500 ms. */
  readonly completionRetryDelaysMs?: readonly number[];
}

const COMPLETION_RETRY_DELAYS_MS: readonly number[] = [100, 500];

/**
 * Records an effect's outcome, retrying a few times: after a known Discord success, losing this write would leave
 * the claim at 'claimed', and a replay could not tell that the action happened. Returns the last error if every
 * attempt failed. Runs before dependents, but they do not wait on its success: the action itself is known.
 */
async function completeWithRetry(store: Store, key: string, outcome: 'applied' | 'failed', delaysMs: readonly number[]): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 1]));
    try {
      await store.completeEffect(key, outcome);
      return undefined;
    } catch (error) {
      lastError = error;
    }
  }
  return lastError ?? new Error('completeEffect failed');
}

/**
 * Carries out effects: the planner decides, this applies, the store remembers what was applied.
 *
 * Claim before apply: an external effect or staff post claims its key first and is applied only by the caller that
 * claimed it, so a replay or a concurrent duplicate is never applied twice (at-most-once; a crash after the claim is
 * not retried). Record effects claim their key inside the store write itself. An effect whose dependsOn was not
 * applied is skipped; a dependency applied by an earlier run of the same batch counts as applied, so a record lost
 * after its action succeeded is written on replay without repeating the action.
 */
export function createExecutor(deps: ExecutorDeps): Executor {
  return {
    async execute(effects, origin) {
      const mode = await deps.mode();
      const plan = planEffects(effects, { mode, origin });
      const outcomes: EffectOutcome[] = plan.skipped.map(({ effect, why }) => ({ effect, status: 'skipped', why }));
      const statusOf = new Map<string, EffectStatus>();
      /** Keys whose action happened, in this batch or an earlier run of it. */
      const satisfied = new Set<string>();

      for (const effect of plan.run) {
        let outcome: EffectOutcome;
        if (effect.dependsOn !== undefined && !satisfied.has(effect.dependsOn)) {
          outcome = { effect, status: 'skipped', why: 'dependency-skipped' };
        } else {
          try {
            outcome = await apply(effect, deps, statusOf);
          } catch (error) {
            outcome = { effect, status: 'failed', error };
          }
        }
        statusOf.set(effect.idempotencyKey, outcome.status);
        if (outcome.status === 'applied' || outcome.alreadyApplied) satisfied.add(effect.idempotencyKey);
        outcomes.push(outcome);
      }

      const failed = outcomes.flatMap((o) => (o.status === 'failed' ? [{ effect: o.effect, error: o.error }] : []));
      return { ...plan, outcomes, failed };
    },
  };
}

async function apply(effect: Effect, deps: ExecutorDeps, statusOf: ReadonlyMap<string, EffectStatus>): Promise<EffectOutcome> {
  const { discord, store } = deps;
  const key = effect.idempotencyKey;

  if (effectClass(effect) === 'external' || effectClass(effect) === 'staff-post') {
    const claim = await store.claimEffect(key, effect.kind);
    if (!claim.claimed) return { effect, status: 'duplicate', alreadyApplied: claim.outcome === 'applied' };
    // The Discord result decides the outcome; a failure to record completion afterwards does not change it.
    let actionError: unknown;
    let failed = false;
    try {
      await applyClaimed(effect, discord);
    } catch (error) {
      failed = true;
      actionError = error;
    }
    const completionError = await completeWithRetry(store, key, failed ? 'failed' : 'applied', deps.completionRetryDelaysMs ?? COMPLETION_RETRY_DELAYS_MS);
    // Still unrecorded: the claim stays 'claimed', the action is never reissued, and listUnfinishedClaims shows it.
    if (completionError !== undefined && !failed) return { effect, status: 'applied', error: completionError };
    return failed ? { effect, status: 'failed', error: actionError } : { effect, status: 'applied' };
  }

  switch (effect.kind) {
    case 'recordCase': {
      const dm: DmStatus | undefined =
        effect.dmKey === undefined ? undefined : statusOf.get(effect.dmKey) === 'applied' ? 'sent' : statusOf.get(effect.dmKey) === 'failed' ? 'failed' : 'skipped';
      const metadata = dm === undefined ? effect.case.metadata : { ...effect.case.metadata, dm };
      const created = await store.createCase(key, { ...effect.case, metadata, reason: effect.reason });
      // Records claim their key in the same transaction as the write, so a claimed key means it was written.
      if (!created) return { effect, status: 'duplicate', alreadyApplied: true };
      // The case is stored; a failed mod-log post is reported but does not undo it.
      const detail = { caseNumber: created.caseNumber, ...(dm === undefined ? {} : { dm }) };
      try {
        await discord.sendMessage({ channelId: effect.modLog.channelId, content: `Case #${created.caseNumber} · ${effect.modLog.summary}` });
      } catch (error) {
        return { effect, status: 'applied', detail, error };
      }
      return { effect, status: 'applied', detail };
    }
    case 'setKillSwitch': {
      const result = await store.setKillSwitch(key, {
        guildId: effect.guildId,
        from: effect.from,
        state: effect.state,
        configured: effect.configured,
        actorId: effect.actorId,
      });
      // A replay cannot tell whether the earlier run applied or lost a race, so it satisfies nothing.
      if (!result) return { effect, status: 'duplicate' };
      return { effect, status: result.result === 'applied' ? 'applied' : 'refused', detail: result };
    }
    default:
      // Notes, reports and intake mutes land with the Phase 1 adapter work.
      throw new Error(`effect ${effect.kind} is not supported by this executor yet`);
  }
}

async function applyClaimed(effect: Effect, discord: DiscordPort): Promise<void> {
  switch (effect.kind) {
    case 'deleteMessage':
      return discord.deleteMessage(effect);
    case 'timeoutMember':
      return discord.timeoutMember(effect);
    case 'kickMember':
      return discord.kickMember(effect);
    case 'banMember':
      return discord.banMember(effect);
    case 'sendModLog':
      return discord.sendMessage({ channelId: effect.channelId, content: effect.text });
    default:
      throw new Error(`effect ${effect.kind} is not supported by this executor yet`);
  }
}
