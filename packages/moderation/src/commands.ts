import type { CommandOptionSpec, CommandSpec } from '@dctk/core';

/** Discord's audit-log reason limit. */
export const MAX_REASON_LENGTH = 512;

const reason = (description = 'Why. Shown in the mod-log and the audit log.'): CommandOptionSpec => ({
  name: 'reason',
  description,
  type: 'string',
  required: true,
  minLength: 1,
  maxLength: MAX_REASON_LENGTH,
});
const user = (description: string): CommandOptionSpec => ({ name: 'user', description, type: 'user', required: true });
const channel = (description: string): CommandOptionSpec => ({ name: 'channel', description, type: 'channel', required: true });

/** The moderation slash commands, as data. discord-node registers them; the handlers below answer them. */
export const moderationCommands: readonly CommandSpec[] = [
  { name: 'warn', description: 'Warn a member', access: 'moderator', options: [user('Member to warn'), reason()] },
  {
    name: 'timeout',
    description: 'Time out a member',
    access: 'moderator',
    options: [
      user('Member to time out'),
      { name: 'duration', description: 'How long, such as 10m, 2h, 1d (at most 28d)', type: 'string', required: true, maxLength: 20 },
      reason(),
    ],
  },
  { name: 'untimeout', description: 'End a member’s timeout', access: 'moderator', options: [user('Member to release'), reason()] },
  { name: 'kick', description: 'Kick a member', access: 'moderator', options: [user('Member to kick'), reason()] },
  {
    name: 'ban',
    description: 'Ban a user',
    access: 'moderator',
    options: [
      user('User to ban'),
      reason(),
      { name: 'delete_message_days', description: 'Delete their messages from the last N days (0-7)', type: 'integer', minValue: 0, maxValue: 7 },
    ],
  },
  {
    name: 'unban',
    description: 'Lift a ban',
    access: 'moderator',
    options: [
      { name: 'user_id', description: 'ID of the banned user', type: 'string', required: true, minLength: 17, maxLength: 20 },
      reason(),
    ],
  },
  {
    name: 'slowmode',
    description: 'Set a channel’s slowmode',
    access: 'moderator',
    options: [
      channel('Channel'),
      { name: 'seconds', description: 'Seconds between messages (0 turns slowmode off)', type: 'integer', required: true, minValue: 0, maxValue: 21_600 },
      reason(),
    ],
  },
  { name: 'lock', description: 'Stop members posting in a channel', access: 'moderator', options: [channel('Channel to lock'), reason()] },
  { name: 'unlock', description: 'Let members post in a channel again', access: 'moderator', options: [channel('Channel to unlock'), reason()] },
  {
    name: 'case',
    description: 'Look up a case',
    access: 'moderator',
    options: [{ name: 'number', description: 'Case number', type: 'integer', required: true, minValue: 1 }],
  },
  { name: 'cases', description: 'List a member’s recent cases', access: 'moderator', options: [user('Member')] },
  {
    name: 'note',
    description: 'Add a note to a case',
    access: 'moderator',
    options: [
      { name: 'case', description: 'Case number', type: 'integer', required: true, minValue: 1 },
      { name: 'text', description: 'The note', type: 'string', required: true, minLength: 1, maxLength: 1_000 },
    ],
  },
  {
    name: 'killswitch',
    description: 'Show or change the bot’s kill switch',
    access: 'moderator',
    subcommands: [
      { name: 'status', description: 'Show the current state' },
      { name: 'pause-automation', description: 'Pause every automod effect; manual moderation keeps working', options: [reason()] },
      { name: 'full-stop', description: 'Stop every bot action except kill-switch changes', options: [reason()] },
      { name: 'resume', description: 'Return to normal', options: [reason()] },
    ],
  },
];
