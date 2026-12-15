import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import { readPortOf, type ClaimOutcome, type ReadPort, type Store } from './ports.js';
import type { CaseRecord, KillSwitchState, NewCase, NewCaseNote, ReportRecord, TransitionResult } from './records.js';

export interface ClaimRecord {
  readonly kind: EffectKind | 'record';
  readonly outcome: ClaimOutcome | 'claimed';
}

export interface MemoryStore extends Store {
  /** Snapshots: copies, so a test cannot change the store by editing them. */
  cases(): readonly CaseRecord[];
  notes(): readonly NewCaseNote[];
  reports(): readonly ReportRecord[];
  claims(): ReadonlyMap<string, ClaimRecord>;
}

export interface MemoryStoreOptions {
  /** Clock for createdAt stamps and report windows. Defaults to the system clock. */
  readonly now?: () => Date;
}

/**
 * In-memory Store for tests and the example bot. Not for production: nothing survives a restart.
 *
 * Mirrors the SQL store's semantics: idempotency keys are unique across the store (not per guild), each write claims
 * its key in the same step, and every check-then-write runs without awaiting in between, so it is atomic. Reads
 * return copies.
 */
export function createMemoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const now = options.now ?? (() => new Date());
  const claimed = new Map<string, ClaimRecord>();
  const cases: CaseRecord[] = [];
  const notes: NewCaseNote[] = [];
  const reports: ReportRecord[] = [];
  const mutes = new Set<string>();
  /** (guildId, reportId) of every submission, whatever its result: the intake identity. */
  const intakes = new Set<string>();
  const killSwitch = new Map<Snowflake, KillSwitchState>();

  const pair = (a: string, b: string) => `${a}\u0000${b}`;
  const reportAt = (guildId: Snowflake, reportId: string) => reports.findIndex((r) => r.guildId === guildId && r.reportId === reportId);
  /** Claims a key for a record write. Synchronous, so the caller's write that follows is part of the same step. */
  const claimForRecord = (key: string): boolean => {
    if (claimed.has(key)) return false;
    claimed.set(key, { kind: 'record', outcome: 'applied' });
    return true;
  };
  const insertCase = (input: NewCase): number => {
    const caseNumber = cases.filter((c) => c.guildId === input.guildId).length + 1;
    cases.push(copy({ ...input, caseNumber, status: 'open' as const, createdAt: now() }));
    return caseNumber;
  };
  const conflict = (guildId: Snowflake, reportId: string): TransitionResult => ({
    result: 'conflict',
    status: reports[reportAt(guildId, reportId)]?.status ?? null,
  });

  return {
    cases: () => copy(cases),
    notes: () => copy(notes),
    reports: () => copy(reports),
    claims: () => new Map(claimed),

    async claimEffect(key, kind) {
      const previous = claimed.get(key);
      if (previous) return { claimed: false, outcome: previous.outcome };
      claimed.set(key, { kind, outcome: 'claimed' });
      return { claimed: true };
    },
    async completeEffect(key, outcome) {
      const claim = claimed.get(key);
      if (!claim) throw new Error(`key ${key} was never claimed`);
      claimed.set(key, { ...claim, outcome });
    },

    async createCase(key, input) {
      if (!claimForRecord(key)) return undefined;
      return { caseNumber: insertCase(input) };
    },
    async addCaseNote(key, input) {
      if (!cases.some((c) => c.guildId === input.guildId && c.caseNumber === input.caseNumber)) {
        throw new Error(`no case #${input.caseNumber}`);
      }
      if (!claimForRecord(key)) return false;
      notes.push(copy(input));
      return true;
    },
    async getCase(guildId, caseNumber) {
      return copy(cases.find((c) => c.guildId === guildId && c.caseNumber === caseNumber));
    },
    async listCases(guildId, targetUserId, limit) {
      return copy(cases.filter((c) => c.guildId === guildId && c.targetUserId === targetUserId).reverse().slice(0, limit));
    },

    async submitReport(key, input, policy) {
      const identity = pair(input.guildId, input.reportId);
      if (claimed.has(key) || intakes.has(identity)) return undefined;
      intakes.add(identity);
      const at = now();
      const ms = at.getTime();
      if (mutes.has(pair(input.guildId, input.reporterId))) {
        claimForRecord(key);
        return { result: 'muted' };
      }
      const last = reports.findLast((r) => r.guildId === input.guildId && r.reporterId === input.reporterId);
      if (last && ms - last.createdAt.getTime() < policy.cooldownSeconds * 1000) {
        claimForRecord(key);
        return { result: 'cooldown' };
      }
      const open = reports.findLast(
        (r) =>
          r.guildId === input.guildId &&
          r.reportedUserId === input.reportedUserId &&
          r.duplicateOf === null &&
          (r.status === 'open' || r.status === 'claimed') &&
          ms - r.createdAt.getTime() < policy.duplicateWindowSeconds * 1000,
      );
      claimForRecord(key);
      const base = { ...input, status: 'open' as const, claimedBy: null, resolutionReason: null, duplicateCount: 0, queueMessageId: null, caseNumber: null, createdAt: at };
      if (open) {
        reports.push(copy({ ...base, duplicateOf: open.reportId }));
        const index = reportAt(open.guildId, open.reportId);
        reports[index] = { ...open, duplicateCount: open.duplicateCount + 1 };
        return { result: 'folded', into: open.reportId };
      }
      reports.push(copy({ ...base, duplicateOf: null }));
      return { result: 'created' };
    },
    async transitionReport(key, input) {
      if (claimed.has(key)) return undefined;
      const index = reportAt(input.guildId, input.reportId);
      const report = reports[index];
      if (!report || report.duplicateOf !== null || !input.from.includes(report.status)) {
        claimForRecord(key);
        return conflict(input.guildId, input.reportId);
      }
      claimForRecord(key);
      reports[index] = {
        ...report,
        status: input.to,
        ...(input.to === 'claimed' ? { claimedBy: input.actorId } : { resolutionReason: input.reason }),
      };
      return { result: 'applied' };
    },
    async escalateReport(key, input) {
      if (claimed.has(key)) return undefined;
      const index = reportAt(input.guildId, input.reportId);
      const report = reports[index];
      if (!report || report.duplicateOf !== null || !input.from.includes(report.status)) {
        claimForRecord(key);
        return conflict(input.guildId, input.reportId);
      }
      claimForRecord(key);
      const caseNumber = insertCase({ ...input.case, guildId: report.guildId });
      reports[index] = { ...report, status: 'escalated', caseNumber };
      return { result: 'applied', caseNumber };
    },
    async setReportQueueMessage(guildId, reportId, messageId) {
      const index = reportAt(guildId, reportId);
      const report = reports[index];
      if (!report) throw new Error(`no report ${reportId}`);
      reports[index] = { ...report, queueMessageId: messageId };
    },
    async getReport(guildId, reportId) {
      return copy(reports[reportAt(guildId, reportId)]);
    },
    async findOpenReport(guildId, reportedUserId) {
      return copy(
        reports.findLast(
          (r) =>
            r.guildId === guildId &&
            r.reportedUserId === reportedUserId &&
            r.duplicateOf === null &&
            (r.status === 'open' || r.status === 'claimed'),
        ),
      );
    },
    async lastReportAt(guildId, reporterId) {
      return copy(reports.findLast((r) => r.guildId === guildId && r.reporterId === reporterId)?.createdAt);
    },
    async setReportIntakeMuted(key, input) {
      if (!claimForRecord(key)) return false;
      if (input.muted) mutes.add(pair(input.guildId, input.userId));
      else mutes.delete(pair(input.guildId, input.userId));
      return true;
    },
    async isReportIntakeMuted(guildId, userId) {
      return mutes.has(pair(guildId, userId));
    },

    async getKillSwitch(guildId) {
      return killSwitch.get(guildId);
    },
    async setKillSwitch(key, input) {
      if (!claimForRecord(key)) return undefined;
      const current = killSwitch.get(input.guildId) ?? input.configured;
      if (current !== input.from) return { result: 'conflict', current };
      killSwitch.set(input.guildId, input.state);
      return { result: 'applied' };
    },
  };
}

/** Deep copy of plain records: objects, arrays, Dates and primitives. */
function copy<T>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => copy(item)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)])) as T;
  }
  return value;
}

/** A read-only port over a fresh or given in-memory store, for handler tests. */
export function createMemoryReadPort(store: Store = createMemoryStore()): ReadPort {
  return readPortOf(store);
}
