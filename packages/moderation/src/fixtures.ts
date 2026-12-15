import type { ActorFacts, CommandInvoked, CommandOptionValue, MemberFacts } from '@dctk/core';
import type { ModerationConfig } from './config.js';

/** Placeholder IDs; no real member data. */
export const ids = {
  guild: '100000000000000001',
  modLog: '100000000000000002',
  channel: '100000000000000010',
  developerRole: '100000000000000501',
  masterTesterRole: '100000000000000502',
  memberRole: '100000000000000503',
  moderator: '100000000000000300',
  member: '100000000000000200',
  owner: '100000000000000900',
  bot: '100000000000000999',
} as const;

export const config: ModerationConfig = {
  channels: { modLog: ids.modLog },
  roles: { moderators: [ids.developerRole, ids.masterTesterRole] },
  modules: { moderation: { dm: true, channelControls: false } },
};

export const moderatorActor: ActorFacts = { userId: ids.moderator, roleIds: [ids.developerRole], isGuildOwner: false };
export const memberActor: ActorFacts = { userId: ids.member, roleIds: [ids.memberRole], isGuildOwner: false };

export const memberFacts = (overrides: Partial<MemberFacts> = {}): MemberFacts => ({
  userId: ids.member,
  roleIds: [ids.memberRole],
  highestRolePosition: 1,
  isBot: false,
  inGuild: true,
  ...overrides,
});

/** A normalized slash command as the adapter would build it. */
export function command(
  commandName: string,
  options: Record<string, CommandOptionValue>,
  extra: { actor?: ActorFacts; members?: Record<string, MemberFacts>; subcommand?: string; interactionId?: string } = {},
): CommandInvoked {
  return {
    kind: 'command.invoked',
    interactionId: extra.interactionId ?? 'interaction-1',
    guildId: ids.guild,
    channelId: ids.channel,
    commandName,
    ...(extra.subcommand ? { subcommand: extra.subcommand } : {}),
    options,
    actor: extra.actor ?? moderatorActor,
    guildOwnerId: ids.owner,
    botUserId: ids.bot,
    botHighestRolePosition: 10,
    members: extra.members ?? (typeof options['user'] === 'string' ? { user: memberFacts({ userId: options['user'] }) } : {}),
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
}
