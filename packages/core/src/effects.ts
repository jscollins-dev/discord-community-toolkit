import type { Snowflake } from './events.js';

export type CaseAction = 'warn' | 'timeout' | 'kick' | 'ban' | 'automod';

interface EffectBase {
  /** Same key = same action. The executor applies each key at most once. */
  readonly idempotencyKey: string;
  /** Required for every effect; empty reasons are refused by the planner. */
  readonly reason: string;
}

/**
 * What a handler wants to happen. Handlers return effects; they never call Discord or the database.
 * That is what makes the kill switch, dry-run mode, idempotency and fixture tests possible.
 */
export type Effect =
  | (EffectBase & { readonly kind: 'deleteMessage'; readonly guildId: Snowflake; readonly channelId: Snowflake; readonly messageId: Snowflake })
  | (EffectBase & { readonly kind: 'timeoutMember'; readonly guildId: Snowflake; readonly userId: Snowflake; readonly durationMs: number })
  | (EffectBase & { readonly kind: 'kickMember'; readonly guildId: Snowflake; readonly userId: Snowflake })
  | (EffectBase & { readonly kind: 'banMember'; readonly guildId: Snowflake; readonly userId: Snowflake; readonly deleteMessageSeconds: number })
  | (EffectBase & {
      readonly kind: 'createCase';
      readonly guildId: Snowflake;
      readonly targetUserId: Snowflake;
      readonly moderatorId: Snowflake | null;
      readonly action: CaseAction;
    })
  | (EffectBase & { readonly kind: 'sendModLog'; readonly guildId: Snowflake; readonly channelId: Snowflake; readonly text: string });

export type EffectKind = Effect['kind'];

const PUNITIVE: ReadonlySet<EffectKind> = new Set<EffectKind>(['deleteMessage', 'timeoutMember', 'kickMember', 'banMember']);

/** Punitive effects act on a member or their content. Automation pauses these first. */
export function isPunitive(effect: Effect): boolean {
  return PUNITIVE.has(effect.kind);
}
