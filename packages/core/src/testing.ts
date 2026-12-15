import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import { readPortOf, type ReadPort, type Store } from './ports.js';
import type { CaseRecord, KillSwitchState, NewCaseNote, ReportRecord } from './records.js';

export interface MemoryStore extends Store {
  readonly cases: readonly CaseRecord[];
  readonly notes: readonly NewCaseNote[];
  readonly reports: readonly ReportRecord[];
  readonly applied: ReadonlyMap<string, EffectKind>;
}

export interface MemoryStoreOptions {
  /** Clock for createdAt stamps. Defaults to the system clock. */
  readonly now?: () => Date;
}

/** In-memory Store for tests and the example bot. Not for production: nothing survives a restart. */
export function createMemoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const now = options.now ?? (() => new Date());
  const applied = new Map<string, EffectKind>();
  const cases: CaseRecord[] = [];
  const caseByKey = new Map<string, number>();
  const notes: NewCaseNote[] = [];
  const reports: ReportRecord[] = [];
  const reporterLast = new Map<string, Date>();
  const mutes = new Set<string>();
  const killSwitch = new Map<Snowflake, KillSwitchState>();
  // Serializes case creation per guild, as the app's advisory lock does, even though callers interleave.
  const caseLocks = new Map<Snowflake, Promise<unknown>>();

  const pair = (a: string, b: string) => `${a}\u0000${b}`;
  const findReport = (guildId: Snowflake, reportId: string) => reports.findIndex((r) => r.guildId === guildId && r.reportId === reportId);

  return {
    cases,
    notes,
    reports,
    applied,
    async isEffectDone(key) {
      return applied.has(key);
    },
    async markEffectDone(key, kind) {
      applied.set(key, kind);
    },

    createCase(input) {
      const previous = caseLocks.get(input.guildId) ?? Promise.resolve();
      const next = previous.then(async () => {
        const existing = caseByKey.get(input.idempotencyKey);
        if (existing !== undefined) return { caseNumber: existing };
        const last = cases.filter((c) => c.guildId === input.guildId).length;
        await Promise.resolve(); // a real store awaits the database between reading and writing
        const caseNumber = last + 1;
        const { idempotencyKey, ...fields } = input;
        cases.push({ ...fields, caseNumber, status: 'open', createdAt: now() });
        caseByKey.set(idempotencyKey, caseNumber);
        return { caseNumber };
      });
      caseLocks.set(input.guildId, next.catch(() => undefined));
      return next;
    },
    async getCase(guildId, caseNumber) {
      return cases.find((c) => c.guildId === guildId && c.caseNumber === caseNumber);
    },
    async listCases(guildId, targetUserId, limit) {
      return cases
        .filter((c) => c.guildId === guildId && c.targetUserId === targetUserId)
        .reverse()
        .slice(0, limit);
    },
    async addCaseNote(input) {
      if (!cases.some((c) => c.guildId === input.guildId && c.caseNumber === input.caseNumber)) {
        throw new Error(`no case #${input.caseNumber}`);
      }
      notes.push(input);
    },

    async createReport(input) {
      if (findReport(input.guildId, input.reportId) >= 0) return;
      const createdAt = now();
      reports.push({
        ...input,
        status: 'open',
        claimedBy: null,
        resolutionReason: null,
        duplicateCount: 0,
        queueMessageId: null,
        caseNumber: null,
        createdAt,
      });
      reporterLast.set(pair(input.guildId, input.reporterId), createdAt);
    },
    async getReport(guildId, reportId) {
      return reports[findReport(guildId, reportId)];
    },
    async updateReport(guildId, reportId, patch) {
      const at = findReport(guildId, reportId);
      const report = reports[at];
      if (!report) throw new Error(`no report ${reportId}`);
      const { addDuplicate, ...fields } = patch;
      reports[at] = { ...report, ...fields, duplicateCount: report.duplicateCount + (addDuplicate ? 1 : 0) };
    },
    async findOpenReport(guildId, reportedUserId) {
      return reports.findLast(
        (r) =>
          r.guildId === guildId &&
          r.reportedUserId === reportedUserId &&
          r.duplicateOf === null &&
          (r.status === 'open' || r.status === 'claimed'),
      );
    },
    async lastReportAt(guildId, reporterId) {
      return reporterLast.get(pair(guildId, reporterId));
    },
    async setReportIntakeMuted(guildId, userId, muted) {
      if (muted) mutes.add(pair(guildId, userId));
      else mutes.delete(pair(guildId, userId));
    },
    async isReportIntakeMuted(guildId, userId) {
      return mutes.has(pair(guildId, userId));
    },

    async getKillSwitch(guildId) {
      return killSwitch.get(guildId) ?? 'normal';
    },
    async setKillSwitch(guildId, state) {
      killSwitch.set(guildId, state);
    },
  };
}

/** A read-only port over a fresh or given in-memory store, for handler tests. */
export function createMemoryReadPort(store: Store = createMemoryStore()): ReadPort {
  return readPortOf(store);
}
