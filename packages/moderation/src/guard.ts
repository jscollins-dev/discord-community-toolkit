import type { ActorFacts, CommandInvoked, MemberFacts, Snowflake } from '@dctk/core';

export const NOT_A_MODERATOR = 'Only moderators can use this command.';

/** The real permission check: Discord's command visibility can be changed by server admins. */
export function isModerator(actor: ActorFacts, moderatorRoles: readonly Snowflake[]): boolean {
  return actor.roleIds.some((role) => moderatorRoles.includes(role));
}

/**
 * Why the bot must not act on this member, or undefined when it may. Covers moderators (members holding one of
 * the configured moderator roles), the bot itself, the server owner, and anyone whose highest role is at or
 * above the bot's.
 */
export function hierarchyRefusal(
  event: CommandInvoked,
  target: MemberFacts,
  moderatorRoles: readonly Snowflake[],
): string | undefined {
  // The adapter could not load the member's roles: fail closed rather than guess the hierarchy.
  if (target.incomplete) return 'I couldn’t check that member’s roles, so I can’t act on them right now. Please try again.';
  if (target.userId === event.botUserId) return 'I can’t take moderation actions against myself.';
  if (target.userId === event.guildOwnerId) return 'I can’t take moderation actions against the server owner.';
  if (target.roleIds.some((role) => moderatorRoles.includes(role))) return 'I can’t take moderation actions against a moderator.';
  if (target.inGuild && target.highestRolePosition >= event.botHighestRolePosition) {
    return 'That member’s highest role is at or above mine, so I can’t act on them.';
  }
  return undefined;
}
