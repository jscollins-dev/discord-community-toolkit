import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import type { KillSwitchState } from './policy.js';
import type { NewCase, Store } from './ports.js';

export interface MemoryStore extends Store {
  readonly cases: readonly (NewCase & { caseNumber: number })[];
}

/** In-memory Store for tests and the example bot. Not for production: nothing survives a restart. */
export function createMemoryStore(): MemoryStore {
  const done = new Map<string, EffectKind>();
  const cases: (NewCase & { caseNumber: number })[] = [];
  const killSwitch = new Map<Snowflake, KillSwitchState>();

  return {
    cases,
    async isEffectDone(key) {
      return done.has(key);
    },
    async markEffectDone(key, kind) {
      done.set(key, kind);
    },
    async createCase(input) {
      const caseNumber = cases.filter((c) => c.guildId === input.guildId).length + 1;
      cases.push({ ...input, caseNumber });
      return { caseNumber };
    },
    async getKillSwitch(guildId) {
      return killSwitch.get(guildId) ?? 'off';
    },
    async setKillSwitch(guildId, state) {
      killSwitch.set(guildId, state);
    },
  };
}
