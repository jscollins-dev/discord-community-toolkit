/**
 * Discord permission bits the toolkit may ask for. Values are from Discord's API docs; discord-node
 * has a test that checks them against discord.js. Administrator is listed only so it can be refused.
 */
export const Permission = {
  KickMembers: 1n << 1n,
  BanMembers: 1n << 2n,
  Administrator: 1n << 3n,
  ViewAuditLog: 1n << 7n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  ManageMessages: 1n << 13n,
  EmbedLinks: 1n << 14n,
  ReadMessageHistory: 1n << 16n,
  ModerateMembers: 1n << 40n,
} as const;

export type PermissionName = keyof typeof Permission;

export type Feature = 'automod' | 'moderation' | 'reports';

const BASE: readonly PermissionName[] = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];

const BY_FEATURE: Readonly<Record<Feature, readonly PermissionName[]>> = {
  automod: ['ManageMessages', 'ModerateMembers'],
  moderation: ['KickMembers', 'BanMembers', 'ModerateMembers', 'ViewAuditLog'],
  reports: [],
};

/** The bot's invite permissions for the enabled features. Never includes Administrator. */
export function permissionsFor(features: Iterable<Feature>): bigint {
  let bits = 0n;
  for (const name of BASE) bits |= Permission[name];
  for (const feature of features) {
    for (const name of BY_FEATURE[feature]) bits |= Permission[name];
  }
  if ((bits & Permission.Administrator) !== 0n) {
    throw new Error('refusing to request Administrator');
  }
  return bits;
}
