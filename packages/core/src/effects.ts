import type { MessageButton } from './commands.js';
import type { Snowflake } from './events.js';
import type {
  BoostPeriodEnd,
  BoostPeriodReopen,
  BoostPeriodStart,
  CaseFields,
  EscalationCase,
  KillSwitchState,
  ReportFields,
  ReportIntakePolicy,
  ReportStatus,
  ReportTransition,
} from './records.js';

interface EffectBase {
  /** Same key = same action. The executor claims each key once and never applies it again. */
  readonly idempotencyKey: string;
  /**
   * Required for every effect; blank reasons are refused by the planner. This is the one reason the effect has:
   * it goes to Discord's audit log, and it is the stored reason of a case, report, note, resolution or mute.
   */
  readonly reason: string;
  /**
   * Key of an earlier effect in the same batch. This effect runs only if that one was applied, so a case is never
   * recorded for a ban that failed. Never point at a notifyUser: a DM is best-effort and gates nothing.
   */
  readonly dependsOn?: string;
}

type E<Kind extends string, Fields> = EffectBase & { readonly kind: Kind } & Readonly<Fields>;

/** A staff-channel message the bot posts or edits. */
interface StaffPost {
  readonly channelId: Snowflake;
  readonly text: string;
  readonly buttons?: readonly MessageButton[];
}

/** The mod-log line a record posts once it is stored, or (in dry-run) instead of storing it. */
export interface ModLogLine {
  readonly channelId: Snowflake;
  readonly summary: string;
}

/**
 * What a handler wants to happen. Handlers return effects; they never call Discord or the database.
 * That is what makes the kill switch, dry-run mode, idempotency and fixture tests possible.
 */
export type Effect =
  // external: acts on Discord members, channels or DMs
  | E<'deleteMessage', { guildId: Snowflake; channelId: Snowflake; messageId: Snowflake }>
  | E<'timeoutMember', { guildId: Snowflake; userId: Snowflake; durationMs: number }>
  | E<'untimeoutMember', { guildId: Snowflake; userId: Snowflake }>
  | E<'kickMember', { guildId: Snowflake; userId: Snowflake }>
  | E<'banMember', { guildId: Snowflake; userId: Snowflake; deleteMessageSeconds: number }>
  | E<'unbanMember', { guildId: Snowflake; userId: Snowflake }>
  | E<'setSlowmode', { guildId: Snowflake; channelId: Snowflake; seconds: number }>
  /** exemptRoleIds: the roles that keep posting while the channel is locked. An unlock ignores them. */
  | E<'setChannelLock', { guildId: Snowflake; channelId: Snowflake; locked: boolean; exemptRoleIds: readonly Snowflake[] }>
  /** Best-effort DM. Put it before a kick or ban: after one, Discord no longer delivers it. */
  | E<'notifyUser', { guildId: Snowflake; userId: Snowflake; text: string }>
  /**
   * A message in a members' channel, such as a booster thank-you. Mentions in it never ping. External: skipped in
   * dry-run, where dryRunLog (if given) is posted to the mod-log with the marker instead.
   */
  | E<'sendChannelMessage', { guildId: Snowflake; channelId: Snowflake; text: string; dryRunLog?: ModLogLine }>
  // staff posts
  | E<'sendModLog', { guildId: Snowflake; channelId: Snowflake; text: string }>
  | E<'postReportQueueItem', StaffPost & { guildId: Snowflake; reportId: string }>
  | E<'updateReportQueueItem', StaffPost & { guildId: Snowflake; reportId: string }>
  // records that stay live in dry-run
  /** The note's text is the effect's reason. */
  | E<'addCaseNote', { guildId: Snowflake; caseNumber: number; authorId: Snowflake }>
  /** The report's reason is the effect's reason. The store decides created / folded / cooldown / muted. */
  | E<'submitReport', { report: ReportFields; policy: ReportIntakePolicy }>
  /** Claim, resolve or dismiss. The resolution reason is the effect's reason. */
  | E<'transitionReport', Omit<ReportTransition, 'reason'>>
  /** Opens a member's boost period, unless one is already open. */
  | E<'startBoostPeriod', BoostPeriodStart>
  /** Closes the member's open boost period that started at `startedAt`, if it is still open. */
  | E<'endBoostPeriod', BoostPeriodEnd>
  /**
   * Reopens a closed boost period that Discord says is still running (a stale end closed it). Its key names the end
   * it undoes, so a period closed and reopened again gets a new key each time.
   */
  | E<'reopenBoostPeriod', BoostPeriodReopen>
  // records that become a "[DRY RUN]" mod-log line in dry-run
  | E<
      'recordCase',
      {
        case: CaseFields;
        /** The executor allocates the number, then posts "Case #N" and the summary here. */
        modLog: ModLogLine;
        /** Key of a notifyUser effect in the same batch; its outcome goes on the case as metadata.dm. */
        dmKey?: string;
      }
    >
  /** Opens a case in the report's guild and marks the report escalated with its number, in one step, if it is still in `from`. */
  | E<'escalateReport', { guildId: Snowflake; reportId: string; from: readonly ReportStatus[]; case: EscalationCase; modLog: ModLogLine }>
  /** modLog is optional: leave it out when a note case on the mute posts the line. */
  | E<'muteReportIntake', { guildId: Snowflake; userId: Snowflake; muted: boolean; actorId: Snowflake; modLog?: ModLogLine }>
  // control
  /**
   * Applied only if the guild's kill switch is still `from` when the store writes it (the stored state, or
   * `configured` when none is stored); otherwise refused, and its case (which depends on it) is skipped.
   */
  | E<'setKillSwitch', { guildId: Snowflake; from: KillSwitchState; state: KillSwitchState; configured: KillSwitchState; actorId: Snowflake }>;

export type EffectKind = Effect['kind'];
export type EffectOf<K extends EffectKind> = Extract<Effect, { kind: K }>;

/**
 * How the planner treats an effect:
 * external: member, channel and DM actions, and messages in members' channels. Skipped in dry-run.
 * staff-post: mod-log and report queue messages. Posted in dry-run, with a marker.
 * record: notes, report intake, staff moves and boost periods stay live in dry-run; cases, escalations and intake
 *   mutes become a marked mod-log line instead.
 * control: kill-switch changes. See planEffects for when they pass.
 */
export type EffectClass = 'external' | 'staff-post' | 'record' | 'control';

const CLASS: Readonly<Record<EffectKind, EffectClass>> = {
  deleteMessage: 'external',
  timeoutMember: 'external',
  untimeoutMember: 'external',
  kickMember: 'external',
  banMember: 'external',
  unbanMember: 'external',
  setSlowmode: 'external',
  setChannelLock: 'external',
  notifyUser: 'external',
  sendChannelMessage: 'external',
  sendModLog: 'staff-post',
  postReportQueueItem: 'staff-post',
  updateReportQueueItem: 'staff-post',
  addCaseNote: 'record',
  submitReport: 'record',
  transitionReport: 'record',
  recordCase: 'record',
  escalateReport: 'record',
  muteReportIntake: 'record',
  startBoostPeriod: 'record',
  endBoostPeriod: 'record',
  reopenBoostPeriod: 'record',
  setKillSwitch: 'control',
};

export function effectClass(effect: Effect): EffectClass {
  return CLASS[effect.kind];
}

const PUNITIVE: ReadonlySet<EffectKind> = new Set<EffectKind>(['deleteMessage', 'timeoutMember', 'kickMember', 'banMember']);

/** Punitive effects act on a member or their content. */
export function isPunitive(effect: Effect): boolean {
  return PUNITIVE.has(effect.kind);
}
