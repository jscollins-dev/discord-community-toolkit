import type { Effect, HandlerContext, MemberJoined, MessageCreated } from '@dctk/core';

/**
 * An automod rule. Rules are pure: they look at one event and return effects (delete, timeout, case,
 * mod-log). They never call Discord, so the kill switch and dry-run apply to them automatically.
 *
 * Planned rules (Phase 1): scam links, mass mentions, repeated messages across channels, join raids.
 * Discord's native AutoMod stays the first line; these add what it cannot do.
 */
export interface AutomodRule<Config = unknown> {
  readonly id: string;
  onMessage?(event: MessageCreated, ctx: HandlerContext<Config>): readonly Effect[];
  onMemberJoined?(event: MemberJoined, ctx: HandlerContext<Config>): readonly Effect[];
}

/** Runs every rule against a message and collects their effects. */
export function evaluateMessage<Config>(
  rules: readonly AutomodRule<Config>[],
  event: MessageCreated,
  ctx: HandlerContext<Config>,
): Effect[] {
  return rules.flatMap((rule) => rule.onMessage?.(event, ctx) ?? []);
}

export { fixtures } from './fixtures.js';
