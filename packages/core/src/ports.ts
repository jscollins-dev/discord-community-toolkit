import type { CaseAction, EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import type { KillSwitchState } from './policy.js';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** The Discord actions the executor may take. Implemented by an adapter, such as discord-node. */
export interface DiscordPort {
  deleteMessage(input: { guildId: Snowflake; channelId: Snowflake; messageId: Snowflake; reason: string }): Promise<void>;
  timeoutMember(input: { guildId: Snowflake; userId: Snowflake; durationMs: number; reason: string }): Promise<void>;
  kickMember(input: { guildId: Snowflake; userId: Snowflake; reason: string }): Promise<void>;
  banMember(input: { guildId: Snowflake; userId: Snowflake; deleteMessageSeconds: number; reason: string }): Promise<void>;
  sendMessage(input: { channelId: Snowflake; content: string }): Promise<void>;
}

export interface NewCase {
  readonly guildId: Snowflake;
  readonly targetUserId: Snowflake;
  readonly moderatorId: Snowflake | null;
  readonly action: CaseAction;
  readonly reason: string;
}

/** Persistence the toolkit needs. Implemented by the app (Postgres via Drizzle in production). */
export interface Store {
  isEffectDone(idempotencyKey: string): Promise<boolean>;
  markEffectDone(idempotencyKey: string, kind: EffectKind): Promise<void>;
  /** Allocates the next case number for the guild and stores the case atomically. */
  createCase(input: NewCase): Promise<{ caseNumber: number }>;
  getKillSwitch(guildId: Snowflake): Promise<KillSwitchState>;
  setKillSwitch(guildId: Snowflake, state: KillSwitchState, actorId: Snowflake): Promise<void>;
}
