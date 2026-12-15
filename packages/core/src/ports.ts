import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import type { CaseRecord, KillSwitchState, NewCase, NewCaseNote, NewReport, ReportPatch, ReportRecord } from './records.js';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** The Discord actions the executor may take. Implemented by an adapter, such as discord-node. */
export interface DiscordPort {
  deleteMessage(input: { guildId: Snowflake; channelId: Snowflake; messageId: Snowflake; reason: string }): Promise<void>;
  timeoutMember(input: { guildId: Snowflake; userId: Snowflake; durationMs: number; reason: string }): Promise<void>;
  kickMember(input: { guildId: Snowflake; userId: Snowflake; reason: string }): Promise<void>;
  banMember(input: { guildId: Snowflake; userId: Snowflake; deleteMessageSeconds: number; reason: string }): Promise<void>;
  sendMessage(input: { channelId: Snowflake; content: string }): Promise<void>;
}

/** Persistence the toolkit needs. Implemented by the app (Postgres via Drizzle in production). */
export interface Store {
  isEffectDone(idempotencyKey: string): Promise<boolean>;
  markEffectDone(idempotencyKey: string, kind: EffectKind): Promise<void>;

  /**
   * Allocates the next case number for the guild and stores the case atomically. Numbers are gap-free per guild
   * under concurrency. Idempotent: a second call with the same idempotencyKey returns the first case's number.
   */
  createCase(input: NewCase): Promise<{ caseNumber: number }>;
  getCase(guildId: Snowflake, caseNumber: number): Promise<CaseRecord | undefined>;
  /** Newest first. */
  listCases(guildId: Snowflake, targetUserId: Snowflake, limit: number): Promise<readonly CaseRecord[]>;
  addCaseNote(input: NewCaseNote): Promise<void>;

  createReport(input: NewReport): Promise<void>;
  getReport(guildId: Snowflake, reportId: string): Promise<ReportRecord | undefined>;
  updateReport(guildId: Snowflake, reportId: string, patch: ReportPatch): Promise<void>;
  /** The newest open or claimed report on this member that is not itself a duplicate. */
  findOpenReport(guildId: Snowflake, reportedUserId: Snowflake): Promise<ReportRecord | undefined>;
  /** When this member last filed a report, duplicates included. For the per-reporter cooldown. */
  lastReportAt(guildId: Snowflake, reporterId: Snowflake): Promise<Date | undefined>;
  setReportIntakeMuted(guildId: Snowflake, userId: Snowflake, muted: boolean, actorId: Snowflake): Promise<void>;
  isReportIntakeMuted(guildId: Snowflake, userId: Snowflake): Promise<boolean>;

  /** 'normal' when nothing was stored for the guild. */
  getKillSwitch(guildId: Snowflake): Promise<KillSwitchState>;
  setKillSwitch(guildId: Snowflake, state: KillSwitchState, actorId: Snowflake): Promise<void>;
}

const READ_METHODS = [
  'getCase',
  'listCases',
  'getKillSwitch',
  'getReport',
  'findOpenReport',
  'lastReportAt',
  'isReportIntakeMuted',
] as const satisfies readonly (keyof Store)[];

/** What handlers may read. There are no writes here: handlers change state only by returning effects. */
export type ReadPort = Pick<Store, (typeof READ_METHODS)[number]>;

/** A ReadPort over a Store that exposes only the read methods, so a handler cannot reach a write by casting. */
export function readPortOf(store: Store): ReadPort {
  return Object.freeze({
    getCase: store.getCase.bind(store),
    listCases: store.listCases.bind(store),
    getKillSwitch: store.getKillSwitch.bind(store),
    getReport: store.getReport.bind(store),
    findOpenReport: store.findOpenReport.bind(store),
    lastReportAt: store.lastReportAt.bind(store),
    isReportIntakeMuted: store.isReportIntakeMuted.bind(store),
  });
}
