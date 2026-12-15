import type { MessageButton } from './commands.js';
import type { Snowflake } from './events.js';
import type { CaseFields, KillSwitchState, NewReport, ReportPatch } from './records.js';

interface EffectBase {
  /** Same key = same action. The executor applies each key at most once. */
  readonly idempotencyKey: string;
  /** Required for every effect; empty reasons are refused by the planner. Goes to Discord's audit log where it can. */
  readonly reason: string;
}

type E<Kind extends string, Fields> = EffectBase & { readonly kind: Kind } & Readonly<Fields>;

/** A staff-channel message the bot posts or edits. */
interface StaffPost {
  readonly channelId: Snowflake;
  readonly text: string;
  readonly buttons?: readonly MessageButton[];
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
  | E<'setChannelLock', { guildId: Snowflake; channelId: Snowflake; locked: boolean }>
  /** Best-effort DM. Put it before a kick or ban: after one, Discord no longer delivers it. Never fails the batch. */
  | E<'notifyUser', { guildId: Snowflake; userId: Snowflake; text: string }>
  // staff posts
  | E<'sendModLog', { guildId: Snowflake; channelId: Snowflake; text: string }>
  | E<'postReportQueueItem', StaffPost & { guildId: Snowflake; reportId: string }>
  | E<'updateReportQueueItem', StaffPost & { guildId: Snowflake; reportId: string }>
  // records
  | E<
      'recordCase',
      {
        case: CaseFields;
        /** The executor allocates the number, then posts "Case #N" and the summary to this channel. */
        modLog: { channelId: Snowflake; summary: string };
        /** Key of a notifyUser effect in the same batch; its outcome goes on the case as metadata.dm. */
        dmKey?: string;
        /** For a report escalation: the report that gets this case's number. */
        reportId?: string;
      }
    >
  | E<'addCaseNote', { guildId: Snowflake; caseNumber: number; authorId: Snowflake; text: string }>
  | E<'createReport', { report: NewReport }>
  | E<'updateReport', { guildId: Snowflake; reportId: string; patch: ReportPatch }>
  | E<'muteReportIntake', { guildId: Snowflake; userId: Snowflake; muted: boolean; actorId: Snowflake }>
  // control
  | E<'setKillSwitch', { guildId: Snowflake; state: KillSwitchState; actorId: Snowflake }>;

export type EffectKind = Effect['kind'];
export type EffectOf<K extends EffectKind> = Extract<Effect, { kind: K }>;

/**
 * How the planner treats an effect:
 * external: member, channel and DM actions. Skipped in dry-run.
 * staff-post: mod-log and report queue messages. Posted in dry-run, with a marker.
 * record: cases, notes, reports. Notes and reports are kept in dry-run; a case is not (see planEffects).
 * control: kill-switch changes and their case. Always allowed.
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
  sendModLog: 'staff-post',
  postReportQueueItem: 'staff-post',
  updateReportQueueItem: 'staff-post',
  recordCase: 'record',
  addCaseNote: 'record',
  createReport: 'record',
  updateReport: 'record',
  muteReportIntake: 'record',
  setKillSwitch: 'control',
};

export function effectClass(effect: Effect): EffectClass {
  if (effect.kind === 'recordCase' && effect.case.type === 'killswitch') return 'control';
  return CLASS[effect.kind];
}

const PUNITIVE: ReadonlySet<EffectKind> = new Set<EffectKind>(['deleteMessage', 'timeoutMember', 'kickMember', 'banMember']);

/** Punitive effects act on a member or their content. */
export function isPunitive(effect: Effect): boolean {
  return PUNITIVE.has(effect.kind);
}
