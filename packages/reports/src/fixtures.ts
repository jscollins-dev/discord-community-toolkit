import type { ActorFacts, CommandInvoked, CommandOptionValue, ComponentInvoked, MemberFacts } from '@dctk/core';
import type { ReportsConfig } from './config.js';

/** Placeholder IDs; no real member data. */
export const ids = {
  guild: '100000000000000001',
  modLog: '100000000000000002',
  reports: '100000000000000003',
  channel: '100000000000000010',
  moderatorRole: '100000000000000501',
  memberRole: '100000000000000503',
  moderator: '100000000000000300',
  reporter: '100000000000000400',
  reporter2: '100000000000000401',
  reported: '100000000000000200',
  owner: '100000000000000900',
  bot: '100000000000000999',
} as const;

export const config: ReportsConfig = {
  channels: { modLog: ids.modLog, reports: ids.reports },
  roles: { moderators: [ids.moderatorRole] },
  modules: { reports: { cooldownSeconds: 300, duplicateWindowSeconds: 3_600 } },
};

export const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1) + seconds * 1000);

export const moderatorActor: ActorFacts = { userId: ids.moderator, roleIds: [ids.moderatorRole], isGuildOwner: false };
export const memberActor = (userId: string = ids.reporter): ActorFacts => ({ userId, roleIds: [ids.memberRole], isGuildOwner: false });

const member = (userId: string): MemberFacts => ({ userId, roleIds: [ids.memberRole], highestRolePosition: 1, isBot: false, inGuild: true });

export function reportCommand(
  interactionId: string,
  options: Record<string, CommandOptionValue>,
  extra: { actor?: ActorFacts; createdAt?: Date; commandName?: string; subcommand?: string } = {},
): CommandInvoked {
  return {
    kind: 'command.invoked',
    interactionId,
    guildId: ids.guild,
    channelId: ids.channel,
    commandName: extra.commandName ?? 'report',
    ...(extra.subcommand ? { subcommand: extra.subcommand } : {}),
    options,
    actor: extra.actor ?? memberActor(),
    guildOwnerId: ids.owner,
    botUserId: ids.bot,
    botHighestRolePosition: 10,
    members: typeof options['user'] === 'string' ? { user: member(options['user']) } : {},
    createdAt: extra.createdAt ?? at(0),
  };
}

export function component(interactionId: string, customId: string, fields: Record<string, string> = {}, actor: ActorFacts = moderatorActor): ComponentInvoked {
  return { kind: 'component.invoked', interactionId, guildId: ids.guild, channelId: ids.reports, customId, actor, fields, createdAt: at(60) };
}
