import {
  componentCustomId,
  parseComponentCustomId,
  type ActorFacts,
  type CommandHandler,
  type ComponentHandler,
  type ComponentInvoked,
  type Effect,
  type HandlerResult,
  type InteractionContext,
  type MessageButton,
  type ReportRecord,
  type ReportStatus,
  type Snowflake,
} from '@dctk/core';
import type { ReportsConfig } from './config.js';
import { COMPONENT_IDS, MAX_REPORT_REASON, MAX_STAFF_REASON, REASON_FIELD } from './specs.js';
import { isMessageLink, queueText, quiet, user, type QueueView } from './text.js';

export const ACKNOWLEDGED = 'Thanks. Your report was sent to the moderators.';
export const MUTED = 'You can’t send reports right now.';
export const COOLDOWN = 'Please wait a little before sending another report.';
export const NOT_STAFF = 'Only moderators can do that.';
export const REASON_REQUIRED = 'A reason is required.';

const answer = (content: string, effects: readonly Effect[] = []): HandlerResult => ({ effects, reply: { content, ephemeral: true } });

const isModerator = (actor: ActorFacts, roles: readonly Snowflake[]) => actor.roleIds.some((role) => roles.includes(role));

const LIVE: readonly ReportStatus[] = ['open', 'claimed'];

/** Buttons for a report in this status: none once it is closed. */
export function queueButtons(reportId: string, status: ReportStatus): readonly MessageButton[] {
  if (!LIVE.includes(status)) return [];
  const buttons: MessageButton[] = [];
  if (status === 'open') buttons.push({ customId: componentCustomId(COMPONENT_IDS.claim, reportId), label: 'Claim', style: 'primary' });
  buttons.push(
    { customId: componentCustomId(COMPONENT_IDS.resolve, reportId), label: 'Resolve', style: 'success' },
    { customId: componentCustomId(COMPONENT_IDS.dismiss, reportId), label: 'Dismiss', style: 'secondary' },
    { customId: componentCustomId(COMPONENT_IDS.escalate, reportId), label: 'Escalate to case', style: 'danger' },
  );
  return buttons;
}

// ---------------------------------------------------------------------------------------------------------------
// /report (every member)

/**
 * Files a report. Muted intake and the cooldown are checked here for a clear answer, and rechecked by the store
 * when submitReport runs, together with the duplicate fold, so racing reports cannot slip past them. The reply is
 * the same plain acknowledgement whether the report was new or folded into an open one, and promises no outcome.
 */
export const handleReportCommand: CommandHandler<ReportsConfig> = async (event, ctx) => {
  if (event.commandName === 'report-intake') return reportIntake(event, ctx);
  if (event.commandName !== 'report') return answer('Unknown command.');

  const reporterId = event.actor.userId;
  const reportedUserId = event.members['user']?.userId ?? (typeof event.options['user'] === 'string' ? event.options['user'] : undefined);
  if (!reportedUserId) return answer('I couldn’t find that user.');
  const reason = (typeof event.options['reason'] === 'string' ? event.options['reason'] : '').trim().slice(0, MAX_REPORT_REASON);
  if (!reason) return answer('Please say what happened.');
  const link = typeof event.options['message_link'] === 'string' ? event.options['message_link'].trim() : '';
  if (link && !isMessageLink(link, event.guildId)) return answer('That doesn’t look like a link to a message in this server.');
  if (reportedUserId === reporterId) return answer('You can’t report yourself.');
  if (reportedUserId === event.botUserId) return answer('Please contact a moderator directly about the bot.');

  const { guildId, interactionId: reportId } = event;
  const now = event.createdAt.getTime();
  const policy = ctx.config.modules.reports;
  // A retried interaction finds its own report: answer the same and re-emit the same keys, which the executor dedupes.
  const replay = await ctx.read.getReport(guildId, reportId);
  if (!replay) {
    if (await ctx.read.isReportIntakeMuted(guildId, reporterId)) return answer(MUTED);
    const last = await ctx.read.lastReportAt(guildId, reporterId);
    if (last && now - last.getTime() < policy.cooldownSeconds * 1000) return answer(COOLDOWN);
  }

  const view: QueueView = {
    reportId,
    reporterId,
    reportedUserId,
    reason,
    messageLink: link || null,
    createdAt: event.createdAt,
    status: 'open',
    claimedBy: null,
    resolutionReason: null,
    duplicateCount: 0,
  };
  const submitKey = `${reportId}:report`;
  const effects: readonly Effect[] = [
    {
      kind: 'submitReport',
      idempotencyKey: submitKey,
      reason,
      report: { reportId, guildId, reporterId, reportedUserId, messageLink: view.messageLink },
      policy: { cooldownSeconds: policy.cooldownSeconds, duplicateWindowSeconds: policy.duplicateWindowSeconds },
    },
    // Posted only when the store created a new report: a fold, cooldown or mute is refused and skips this. On a fold
    // the dispatcher edits the original queue item's count from the outcome (into), so no edit is planned here.
    {
      kind: 'postReportQueueItem',
      idempotencyKey: `${reportId}:queue`,
      dependsOn: submitKey,
      reason,
      guildId,
      channelId: ctx.config.channels.reports,
      reportId,
      text: queueText(view),
      buttons: queueButtons(reportId, 'open'),
    },
  ];
  return answer(ACKNOWLEDGED, effects);
};

function queueUpdate(key: string, ctx: InteractionContext<ReportsConfig>, view: QueueView & { guildId: Snowflake }, reason: string, dependsOn?: string): Effect {
  return {
    kind: 'updateReportQueueItem',
    idempotencyKey: key,
    ...(dependsOn ? { dependsOn } : {}),
    reason,
    guildId: view.guildId,
    channelId: ctx.config.channels.reports,
    reportId: view.reportId,
    text: queueText(view),
    buttons: queueButtons(view.reportId, view.status),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// /report-intake mute|unmute (moderators)

const reportIntake: CommandHandler<ReportsConfig> = (event, ctx) => {
  if (!isModerator(event.actor, ctx.config.roles.moderators)) return answer(NOT_STAFF);
  const muted = event.subcommand === 'mute' ? true : event.subcommand === 'unmute' ? false : undefined;
  if (muted === undefined) return answer('Unknown option.');
  const userId = event.members['user']?.userId ?? (typeof event.options['user'] === 'string' ? event.options['user'] : undefined);
  if (!userId) return answer('I couldn’t find that user.');
  const reason = (typeof event.options['reason'] === 'string' ? event.options['reason'] : '').trim().slice(0, MAX_STAFF_REASON);
  if (!reason) return answer(REASON_REQUIRED);

  const verb = muted ? 'Report intake muted' : 'Report intake unmuted';
  const summary = `${verb} for ${user(userId)} · by <@${event.actor.userId}> · Reason: ${quiet(reason)}`;
  const muteKey = `${event.interactionId}:intake`;
  const effects: Effect[] = [
    // No line of its own: the note case below is the one mod-log entry (and the one dry-run preview).
    { kind: 'muteReportIntake', idempotencyKey: muteKey, reason, guildId: event.guildId, userId, muted, actorId: event.actor.userId },
    // The case note the spec asks for, recorded only if the mute was.
    {
      kind: 'recordCase',
      idempotencyKey: `${event.interactionId}:case`,
      dependsOn: muteKey,
      reason,
      case: {
        guildId: event.guildId,
        type: 'note',
        targetUserId: userId,
        actorId: event.actor.userId,
        ruleId: null,
        channelId: null,
        messageLink: null,
        expiresAt: null,
        metadata: { reportIntake: muted ? 'muted' : 'unmuted' },
      },
      modLog: { channelId: ctx.config.channels.modLog, summary },
    },
  ];
  const reply = ctx.config.safety?.dryRun
    ? `Dry run: reports from <@${userId}> would be ${muted ? 'refused' : 'accepted again'}.`
    : `${verb} for <@${userId}>.`;
  return answer(reply, effects);
};

// ---------------------------------------------------------------------------------------------------------------
// Queue buttons and modals (moderators)

const MODAL_TARGET = {
  [COMPONENT_IDS.resolveModal]: 'resolved',
  [COMPONENT_IDS.dismissModal]: 'dismissed',
} as const;

/** Claim, resolve, dismiss and escalate. Resolve, dismiss and escalate arrive as modal submits with a reason. */
export const handleReportComponent: ComponentHandler<ReportsConfig> = async (event, ctx) => {
  const parsed = parseComponentCustomId(event.customId);
  if (!parsed) return answer('Unknown action.');
  if (!isModerator(event.actor, ctx.config.roles.moderators)) return answer(NOT_STAFF);
  const report = await ctx.read.getReport(event.guildId, parsed.arg);
  if (!report || report.duplicateOf !== null) return answer('I couldn’t find that report.');

  if (parsed.id === COMPONENT_IDS.claim) return claim(event, ctx, report);
  if (parsed.id === COMPONENT_IDS.resolveModal || parsed.id === COMPONENT_IDS.dismissModal) {
    return close(event, ctx, report, MODAL_TARGET[parsed.id]);
  }
  if (parsed.id === COMPONENT_IDS.escalateModal) return escalate(event, ctx, report);
  return answer('Unknown action.');
};

const already = (report: ReportRecord) =>
  answer(`This report is already ${report.status}${report.claimedBy && report.status === 'claimed' ? ` by <@${report.claimedBy}>` : ''}.`);

const keyOf = (event: ComponentInvoked, part: string) => `${event.interactionId}:${part}`;

function staffReason(event: ComponentInvoked): string | undefined {
  const reason = event.fields[REASON_FIELD]?.trim();
  return reason ? reason.slice(0, MAX_STAFF_REASON) : undefined;
}

function claim(event: ComponentInvoked, ctx: InteractionContext<ReportsConfig>, report: ReportRecord): HandlerResult {
  if (report.status !== 'open') return already(report);
  const reason = `Claimed by ${event.actor.userId}`;
  const key = keyOf(event, 'transition');
  const effects: Effect[] = [
    { kind: 'transitionReport', idempotencyKey: key, reason, guildId: event.guildId, reportId: report.reportId, from: ['open'], to: 'claimed', actorId: event.actor.userId },
    queueUpdate(keyOf(event, 'queue'), ctx, { ...report, status: 'claimed', claimedBy: event.actor.userId }, reason, key),
  ];
  return answer('You claimed this report.', effects);
}

function close(event: ComponentInvoked, ctx: InteractionContext<ReportsConfig>, report: ReportRecord, to: 'resolved' | 'dismissed'): HandlerResult {
  if (!LIVE.includes(report.status)) return already(report);
  const reason = staffReason(event);
  if (!reason) return answer(REASON_REQUIRED);
  const key = keyOf(event, 'transition');
  const effects: Effect[] = [
    { kind: 'transitionReport', idempotencyKey: key, reason, guildId: event.guildId, reportId: report.reportId, from: LIVE, to, actorId: event.actor.userId },
    queueUpdate(keyOf(event, 'queue'), ctx, { ...report, status: to, resolutionReason: reason }, reason, key),
  ];
  return answer(`Report ${to}.`, effects);
}

function escalate(event: ComponentInvoked, ctx: InteractionContext<ReportsConfig>, report: ReportRecord): HandlerResult {
  if (!LIVE.includes(report.status)) return already(report);
  const reason = staffReason(event);
  if (!reason) return answer(REASON_REQUIRED);
  const key = keyOf(event, 'escalate');
  const summary = `Report escalated · ${user(report.reportedUserId)} · by <@${event.actor.userId}> · Reason: ${quiet(reason)}${
    report.messageLink ? ` · ${report.messageLink}` : ''
  }`;
  const effects: Effect[] = [
    {
      kind: 'escalateReport',
      idempotencyKey: key,
      reason,
      guildId: event.guildId,
      reportId: report.reportId,
      from: LIVE,
      case: {
        type: 'report-escalation',
        targetUserId: report.reportedUserId,
        actorId: event.actor.userId,
        ruleId: null,
        channelId: null,
        messageLink: report.messageLink,
        expiresAt: null,
        metadata: { reportId: report.reportId, reporterId: report.reporterId, duplicates: report.duplicateCount },
      },
      modLog: { channelId: ctx.config.channels.modLog, summary },
    },
  ];
  // In dry-run no case is opened and the report stays open, so its queue item keeps its buttons.
  if (!ctx.config.safety?.dryRun) {
    effects.push(queueUpdate(keyOf(event, 'queue'), ctx, { ...report, status: 'escalated', resolutionReason: reason }, reason, key));
  }
  return answer(ctx.config.safety?.dryRun ? 'Dry run: this report would be escalated to a case.' : 'Escalated to a case.', effects);
}
