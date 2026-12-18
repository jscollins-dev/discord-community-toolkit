/**
 * Discord permission bits the toolkit may ask for. Values are from Discord's API docs; discord-node
 * has a test that checks them against discord.js. Administrator is listed only so it can be refused.
 */
export const Permission = {
  KickMembers: 1n << 1n,
  BanMembers: 1n << 2n,
  Administrator: 1n << 3n,
  ManageChannels: 1n << 4n,
  ViewAuditLog: 1n << 7n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  ManageMessages: 1n << 13n,
  EmbedLinks: 1n << 14n,
  ReadMessageHistory: 1n << 16n,
  ManageRoles: 1n << 28n,
  ModerateMembers: 1n << 40n,
} as const;

export type PermissionName = keyof typeof Permission;

export type Feature = 'automod' | 'moderation' | 'reports' | 'recognition';

const BASE: readonly PermissionName[] = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];

const BY_FEATURE: Readonly<Record<Feature, readonly PermissionName[]>> = {
  // Phase 1 automod only alerts staff; a slowmode suggestion needs channelControls.
  automod: [],
  moderation: ['KickMembers', 'BanMembers', 'ModerateMembers', 'ViewAuditLog'],
  reports: [],
  // Booster thank-yous: View Channel and Send Messages in the recognition channel, which the base set covers.
  recognition: [],
};

/** Slowmode and channel lock. Manage Roles is for the lock's permission overwrite on @everyone. */
const CHANNEL_CONTROLS: readonly PermissionName[] = ['ManageChannels', 'ManageRoles'];

export interface PermissionOptions {
  /**
   * Slowmode and lock/unlock. Off unless the server owner approves giving the bot Manage Channels and Manage
   * Roles; with it off those commands answer "not enabled" instead.
   */
  readonly channelControls?: boolean;
}

/** The bot's invite permissions for the enabled features. Never includes Administrator. */
export function permissionsFor(features: Iterable<Feature>, options: PermissionOptions = {}): bigint {
  let bits = 0n;
  for (const name of BASE) bits |= Permission[name];
  for (const feature of features) {
    for (const name of BY_FEATURE[feature]) bits |= Permission[name];
  }
  if (options.channelControls) {
    for (const name of CHANNEL_CONTROLS) bits |= Permission[name];
  }
  if ((bits & Permission.Administrator) !== 0n) {
    throw new Error('refusing to request Administrator');
  }
  return bits;
}
