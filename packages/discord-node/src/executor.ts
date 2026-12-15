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
}

/**
 * Carries out effects: the planner decides, this applies, the store remembers what was applied.
 *
 * Claim before apply: an external effect or staff post claims its key first and is applied only by the caller that
 * claimed it, so a replay or a concurrent duplicate is never applied twice (at-most-once; a crash after the claim is
 * not retried). Record effects claim their key inside the store write itself. An effect whose dependsOn was not
 * applied is skipped.
 */
export function createExecutor(deps: ExecutorDeps): Executor {
  return {
    async execute(effects, origin) {
      const mode = await deps.mode();
      const plan = planEffects(effects, { mode, origin });
      const outcomes: EffectOutcome[] = plan.skipped.map(({ effect, why }) => ({ effect, status: 'skipped', why }));
      const statusOf = new Map<string, EffectStatus>();

      for (const effect of plan.run) {
        const dependency = effect.dependsOn === undefined ? 'applied' : statusOf.get(effect.dependsOn);
        let outcome: EffectOutcome;
        if (dependency !== 'applied') {
          outcome = { effect, status: 'skipped', why: 'dependency-skipped' };
        } else {
          try {
            outcome = await apply(effect, deps, statusOf);
          } catch (error) {
            outcome = { effect, status: 'failed', error };
          }
        }
        statusOf.set(effect.idempotencyKey, outcome.status);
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
    if (!(await store.claimEffect(key, effect.kind))) return { effect, status: 'duplicate' };
    try {
      await applyClaimed(effect, discord);
    } catch (error) {
      await store.completeEffect(key, 'failed');
      return { effect, status: 'failed', error };
    }
    await store.completeEffect(key, 'applied');
    return { effect, status: 'applied' };
  }

  switch (effect.kind) {
    case 'recordCase': {
      const dm: DmStatus | undefined =
        effect.dmKey === undefined ? undefined : statusOf.get(effect.dmKey) === 'applied' ? 'sent' : statusOf.get(effect.dmKey) === 'failed' ? 'failed' : 'skipped';
      const metadata = dm === undefined ? effect.case.metadata : { ...effect.case.metadata, dm };
      const created = await store.createCase(key, { ...effect.case, metadata, reason: effect.reason });
      if (!created) return { effect, status: 'duplicate' };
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
      const applied = await store.setKillSwitch(key, { guildId: effect.guildId, state: effect.state, actorId: effect.actorId });
      return { effect, status: applied ? 'applied' : 'duplicate' };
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
