import type { ReportRecord, ReportStatus, Snowflake } from '@dctk/core';

/** Stops free text from pinging @everyone, @here, users or roles when the bot posts it. */
export const quiet = (text: string) => text.replace(/@/g, '@​');
export const user = (id: Snowflake) => `<@${id}> (\`${id}\`)`;
export const time = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:f>`;

/** What the queue item shows. A subset of ReportRecord, so a handler can describe a report before it is stored. */
export type QueueView = Pick<
  ReportRecord,
  'reportId' | 'reporterId' | 'reportedUserId' | 'reason' | 'messageLink' | 'createdAt' | 'status' | 'claimedBy' | 'resolutionReason' | 'duplicateCount'
>;

const STATUS: Readonly<Record<ReportStatus, string>> = {
  open: 'Open',
  claimed: 'Claimed',
  resolved: 'Resolved',
  dismissed: 'Dismissed',
  escalated: 'Escalated to a case',
};

/** The staff queue item: reporter, reported member, reason, link if given, time, status. Never message text. */
export function queueText(view: QueueView): string {
  const lines = [
    `**Report** · ${STATUS[view.status]}${view.claimedBy ? ` by <@${view.claimedBy}>` : ''}`,
    `Reported: ${user(view.reportedUserId)}`,
    `Reporter: ${user(view.reporterId)}`,
    `Reason: ${quiet(view.reason)}`,
  ];
  if (view.messageLink) lines.push(`Message: ${view.messageLink}`);
  lines.push(`Filed: ${time(view.createdAt)}`);
  if (view.duplicateCount > 0) lines.push(`Similar reports since: ${view.duplicateCount}`);
  if (view.resolutionReason) lines.push(`Outcome: ${quiet(view.resolutionReason)}`);
  lines.push(`-# Report ${view.reportId}`);
  return lines.join('\n');
}

const MESSAGE_LINK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/\d{17,20}\/\d{17,20}$/;

/** True for a link to a message in this server. Only the link is kept; the message's text never is. */
export function isMessageLink(link: string, guildId: Snowflake): boolean {
  return MESSAGE_LINK.exec(link)?.[1] === guildId;
}
