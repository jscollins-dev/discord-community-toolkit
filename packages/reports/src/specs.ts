import type { CommandOptionSpec, CommandSpec, ComponentSpec, ModalFieldSpec } from '@dctk/core';

export const MAX_REPORT_REASON = 500;
export const MAX_STAFF_REASON = 512;

/** Component ids. Each button or modal custom_id carries the report ID as its argument. */
export const COMPONENT_IDS = {
  claim: 'report.claim',
  resolve: 'report.resolve',
  dismiss: 'report.dismiss',
  escalate: 'report.escalate',
  resolveModal: 'report.resolve-modal',
  dismissModal: 'report.dismiss-modal',
  escalateModal: 'report.escalate-modal',
} as const;

/** The modal field holding the staff member's reason. */
export const REASON_FIELD = 'reason';

const staffReason = (label: string): readonly ModalFieldSpec[] => [
  { id: REASON_FIELD, label, style: 'paragraph', required: true, maxLength: MAX_STAFF_REASON },
];

const reason = (description: string, maxLength: number): CommandOptionSpec => ({
  name: 'reason',
  description,
  type: 'string',
  required: true,
  minLength: 1,
  maxLength,
});

export const reportCommands: readonly CommandSpec[] = [
  {
    name: 'report',
    description: 'Report a member to the moderators',
    access: 'everyone',
    options: [
      { name: 'user', description: 'Who you are reporting', type: 'user', required: true },
      reason('What happened', MAX_REPORT_REASON),
      { name: 'message_link', description: 'Link to the message, if there is one', type: 'string', maxLength: 200 },
    ],
  },
  {
    name: 'report-intake',
    description: 'Stop or allow reports from a member',
    access: 'moderator',
    subcommands: [
      { name: 'mute', description: 'Stop accepting reports from a member', options: [{ name: 'user', description: 'Member', type: 'user', required: true }, reason('Why', MAX_STAFF_REASON)] },
      { name: 'unmute', description: 'Accept reports from a member again', options: [{ name: 'user', description: 'Member', type: 'user', required: true }, reason('Why', MAX_STAFF_REASON)] },
    ],
  },
];

export const reportComponents: readonly ComponentSpec[] = [
  { kind: 'button', id: COMPONENT_IDS.claim },
  { kind: 'button', id: COMPONENT_IDS.resolve, opensModal: COMPONENT_IDS.resolveModal },
  { kind: 'button', id: COMPONENT_IDS.dismiss, opensModal: COMPONENT_IDS.dismissModal },
  { kind: 'button', id: COMPONENT_IDS.escalate, opensModal: COMPONENT_IDS.escalateModal },
  { kind: 'modal', id: COMPONENT_IDS.resolveModal, title: 'Resolve report', fields: staffReason('How was it resolved?') },
  { kind: 'modal', id: COMPONENT_IDS.dismissModal, title: 'Dismiss report', fields: staffReason('Why dismiss it?') },
  { kind: 'modal', id: COMPONENT_IDS.escalateModal, title: 'Escalate to a case', fields: staffReason('Reason for the case') },
];
