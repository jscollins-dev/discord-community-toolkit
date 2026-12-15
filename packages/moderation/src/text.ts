import type { CaseRecord } from '@dctk/core';

/** Stops free text (reasons, notes) from pinging @everyone, @here, users or roles when the bot posts it. */
export function quiet(text: string): string {
  return text.replace(/@/g, '@​');
}

export const user = (id: string) => `<@${id}> (\`${id}\`)`;
export const channel = (id: string) => `<#${id}>`;
export const time = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:f>`;

/** A case as a moderator sees it in /case and /cases. Never contains message text. */
export function describeCase(c: CaseRecord): string {
  const lines = [`**Case #${c.caseNumber}** · ${c.type} · ${c.status} · ${time(c.createdAt)}`];
  if (c.targetUserId) lines.push(`Target: ${user(c.targetUserId)}`);
  lines.push(c.actorId ? `By: <@${c.actorId}>` : `By: automod rule ${c.ruleId ?? 'unknown'}`);
  if (c.channelId) lines.push(`Channel: ${channel(c.channelId)}`);
  lines.push(`Reason: ${quiet(c.reason)}`);
  if (c.messageLink) lines.push(`Message: ${c.messageLink}`);
  if (c.expiresAt) lines.push(`Expires: ${time(c.expiresAt)}`);
  if (typeof c.metadata['dm'] === 'string') lines.push(`DM: ${c.metadata['dm']}`);
  return lines.join('\n');
}
