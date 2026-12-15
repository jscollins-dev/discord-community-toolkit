import { idempotencyKeysOf, planEffects, type DiscordPort, type Effect, type ExecutionMode, type Origin, type Plan, type Store } from '@dctk/core';

export interface ExecutionResult extends Plan {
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

/** Carries out effects: the planner decides, this applies, the store remembers what was applied. */
export function createExecutor(deps: ExecutorDeps): Executor {
  return {
    async execute(effects, origin) {
      const mode = await deps.mode();
      const done = new Set<string>();
      for (const effect of effects) {
        for (const key of idempotencyKeysOf(effect)) {
          if (await deps.store.isEffectDone(key)) done.add(key);
        }
      }
      const plan = planEffects(effects, { mode, origin, isDone: (key) => done.has(key) });

      const failed: { effect: Effect; error: unknown }[] = [];
      for (const effect of plan.run) {
        try {
          await apply(effect, deps);
          await deps.store.markEffectDone(effect.idempotencyKey, effect.kind);
        } catch (error) {
          failed.push({ effect, error });
        }
      }
      return { ...plan, failed };
    },
  };
}

async function apply(effect: Effect, { discord, store }: ExecutorDeps): Promise<void> {
  switch (effect.kind) {
    case 'deleteMessage':
      return discord.deleteMessage(effect);
    case 'timeoutMember':
      return discord.timeoutMember(effect);
    case 'kickMember':
      return discord.kickMember(effect);
    case 'banMember':
      return discord.banMember(effect);
    case 'recordCase': {
      const { caseNumber } = await store.createCase({ ...effect.case, idempotencyKey: effect.idempotencyKey });
      return discord.sendMessage({ channelId: effect.modLog.channelId, content: `Case #${caseNumber} · ${effect.modLog.summary}` });
    }
    case 'sendModLog':
      return discord.sendMessage({ channelId: effect.channelId, content: effect.text });
    case 'setKillSwitch':
      return store.setKillSwitch(effect.guildId, effect.state, effect.actorId);
    default:
      // Phase 1 executor work (member, channel, DM, report and note effects) lands with the adapter changes.
      throw new Error(`effect ${effect.kind} is not supported by this executor yet`);
  }
}
