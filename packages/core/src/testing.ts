import type { EffectKind } from './effects.js';
import type { Snowflake } from './events.js';
import { readPortOf, type ChannelLockEntry, type ClaimOutcome, type ReadPort, type Store } from './ports.js';
import type { BoostPeriod, CaseRecord, KillSwitchState, NewCase, NewCaseNote, RecordResult, ReportIntakeResult, ReportRecord, TransitionResult } from './records.js';

export interface ClaimRecord {
  readonly kind: EffectKind | 'record';
  readonly outcome: ClaimOutcome | 'claimed';
  /** Set for claims made with claimEffect (records complete in the same step). */
  readonly claimedAt?: Date;
  /** For record claims: what the write decided. */
  readonly result?: RecordResult;
}

export interface MemoryStore extends Store {
  /** Snapshots: copies, so a test cannot change the store by editing them. */
  cases(): readonly CaseRecord[];
  notes(): readonly NewCaseNote[];
  reports(): readonly ReportRecord[];
  claims(): ReadonlyMap<string, ClaimRecord>;
  boostPeriods(): readonly BoostPeriod[];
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
  const channelLocks = new Map<string, readonly ChannelLockEntry[]>();
  const cases: CaseRecord[] = [];
  const notes: NewCaseNote[] = [];
  const reports: ReportRecord[] = [];
  const mutes = new Set<string>();
  /** (guildId, reportId) of every submission, whatever its result: the intake identity. */
  const intakes = new Set<string>();
  const killSwitch = new Map<Snowflake, KillSwitchState>();
  const boosts: BoostPeriod[] = [];
  /** (guildId, userId, start ms) of each period closed as superseded: never reopened. */
  const supersededBoosts = new Set<string>();
  const boostId = (guildId: Snowflake, userId: Snowflake, startedAt: Date) => `${guildId}\u0000${userId}\u0000${startedAt.getTime()}`;
  const openBoostAt = (guildId: Snowflake, userId: Snowflake) => boosts.findIndex((b) => b.guildId === guildId && b.userId === userId && b.endedAt === null);
  const boostAt = (guildId: Snowflake, userId: Snowflake, startedAt: Date) =>
    boosts.findIndex((b) => b.guildId === guildId && b.userId === userId && b.startedAt.getTime() === startedAt.getTime());
  /** True when the member has a period that started after startedAt (open or closed): a member's boost start only moves forward. */
  const laterBoostExists = (guildId: Snowflake, userId: Snowflake, startedAt: Date) =>
    boosts.some((b) => b.guildId === guildId && b.userId === userId && b.startedAt.getTime() > startedAt.getTime());
  /** An end observed after a later boost began is moved back to that boost's start, so no two periods overlap. */
  const capEarlierBoosts = (guildId: Snowflake, userId: Snowflake, startedAt: Date) => {
    boosts.forEach((b, i) => {
      if (b.guildId !== guildId || b.userId !== userId || b.startedAt.getTime() >= startedAt.getTime()) return;
      if (b.endedAt !== null && b.endedAt.getTime() > startedAt.getTime()) boosts[i] = { ...b, endedAt: new Date(startedAt.getTime()) };
    });
  };

  const pair = (a: string, b: string) => `${a}\u0000${b}`;
  const reportAt = (guildId: Snowflake, reportId: string) => reports.findIndex((r) => r.guildId === guildId && r.reportId === reportId);
  /** Claims a key for a record write. Synchronous, so the caller's write that follows is part of the same step. */
  const claimForRecord = (key: string, result: RecordResult = { result: 'written' }): boolean => {
    if (claimed.has(key)) return false;
    claimed.set(key, { kind: 'record', outcome: 'applied', result: copy(result) });
    return true;
  };
  /** Case created under each key, for caseByKey. */
  const caseKeys = new Map<string, { guildId: Snowflake; caseNumber: number }>();
  // Every write below prepares its decision and rows first (anything that can throw, such as the clock), then
  // claims and commits with no await and nothing that can throw in between: a failed attempt reserves nothing.
  const prepareCase = (input: NewCase): CaseRecord => {
    const caseNumber = cases.filter((c) => c.guildId === input.guildId).length + 1;
    return copy({ ...input, caseNumber, status: 'open' as const, createdAt: now() });
  };
  const conflict = (guildId: Snowflake, reportId: string): TransitionResult => ({
    result: 'conflict',
    status: reports[reportAt(guildId, reportId)]?.status ?? null,
  });

  return {
    cases: () => copy(cases),
    notes: () => copy(notes),
    reports: () => copy(reports),
    claims: () => new Map([...claimed].map(([key, claim]) => [key, copy(claim)])),
    boostPeriods: () => copy(boosts),

    async claimEffect(key, kind) {
      const previous = claimed.get(key);
      if (previous) return { claimed: false, outcome: previous.outcome };
      claimed.set(key, { kind, outcome: 'claimed', claimedAt: copy(now()) });
      return { claimed: true };
    },
    async listUnfinishedClaims(olderThan) {
      return [...claimed].flatMap(([key, c]) =>
        c.outcome === 'claimed' && c.kind !== 'record' && c.claimedAt && c.claimedAt.getTime() < olderThan.getTime()
          ? [{ key, kind: c.kind, claimedAt: copy(c.claimedAt) }]
          : [],
      );
    },
    async completeEffect(key, outcome) {
      const claim = claimed.get(key);
      if (!claim) throw new Error(`key ${key} was never claimed`);
      claimed.set(key, { ...claim, outcome });
    },

    async createCase(key, input) {
      if (claimed.has(key)) return undefined;
      const row = prepareCase(input);
      claimForRecord(key, { result: 'written', caseNumber: row.caseNumber });
      cases.push(row);
      caseKeys.set(key, { guildId: row.guildId, caseNumber: row.caseNumber });
      return { caseNumber: row.caseNumber };
    },
    async addCaseNote(key, input) {
      if (!cases.some((c) => c.guildId === input.guildId && c.caseNumber === input.caseNumber)) {
        throw new Error(`no case #${input.caseNumber}`);
      }
      if (!claimForRecord(key)) return false;
      notes.push(copy(input));
      return true;
    },
    async recordResult(key) {
      const claim = claimed.get(key);
      return claim?.kind === 'record' ? copy(claim.result) : undefined;
    },
    async caseByKey(key) {
      const at = caseKeys.get(key);
      return at ? copy(cases.find((c) => c.guildId === at.guildId && c.caseNumber === at.caseNumber)) : undefined;
    },
    async getCase(guildId, caseNumber) {
      return copy(cases.find((c) => c.guildId === guildId && c.caseNumber === caseNumber));
    },
    async setCaseDm(guildId, caseNumber, dm) {
      const index = cases.findIndex((c) => c.guildId === guildId && c.caseNumber === caseNumber);
      const found = cases[index];
      if (!found) throw new Error(`no case #${caseNumber}`);
      cases[index] = { ...found, metadata: { ...found.metadata, dm } };
    },
    async getChannelLock(guildId, channelId) {
      return copy(channelLocks.get(pair(guildId, channelId)));
    },
    async saveChannelLock(guildId, channelId, entries) {
      channelLocks.set(pair(guildId, channelId), copy(entries));
    },
    async deleteChannelLock(guildId, channelId) {
      channelLocks.delete(pair(guildId, channelId));
    },
    async latestChannelCase(guildId, channelId, types, beforeCaseNumber = Infinity) {
      return copy(cases.findLast((c) => c.guildId === guildId && c.channelId === channelId && types.includes(c.type) && c.caseNumber < beforeCaseNumber));
    },
    async listCases(guildId, targetUserId, limit) {
      return copy(cases.filter((c) => c.guildId === guildId && c.targetUserId === targetUserId).reverse().slice(0, limit));
    },

    async submitReport(key, input, policy) {
      const identity = pair(input.guildId, input.reportId);
      if (claimed.has(key) || intakes.has(identity)) return undefined;
      // Decide and prepare first.
      const at = now();
      const ms = at.getTime();
      const last = reports.findLast((r) => r.guildId === input.guildId && r.reporterId === input.reporterId);
      const open = reports.findLast(
        (r) =>
          r.guildId === input.guildId &&
          r.reportedUserId === input.reportedUserId &&
          r.duplicateOf === null &&
          (r.status === 'open' || r.status === 'claimed') &&
          ms - r.createdAt.getTime() < policy.duplicateWindowSeconds * 1000,
      );
      const base = { ...input, status: 'open' as const, claimedBy: null, resolutionReason: null, duplicateCount: 0, queueMessageId: null, caseNumber: null, createdAt: at };
      let decision: ReportIntakeResult;
      let row: ReportRecord | undefined;
      if (mutes.has(pair(input.guildId, input.reporterId))) decision = { result: 'muted' };
      else if (last && ms - last.createdAt.getTime() < policy.cooldownSeconds * 1000) decision = { result: 'cooldown' };
      else if (open) {
        decision = { result: 'folded', into: open.reportId };
        row = copy({ ...base, duplicateOf: open.reportId });
      } else {
        decision = { result: 'created' };
        row = copy({ ...base, duplicateOf: null });
      }
      // Then commit: identity, key and rows together.
      intakes.add(identity);
      claimForRecord(key, decision);
      if (row) reports.push(row);
      if (open && decision.result === 'folded') {
        reports[reportAt(open.guildId, open.reportId)] = { ...open, duplicateCount: open.duplicateCount + 1 };
      }
      return decision;
    },
    async transitionReport(key, input) {
      if (claimed.has(key)) return undefined;
      const index = reportAt(input.guildId, input.reportId);
      const report = reports[index];
      if (!report || report.duplicateOf !== null || !input.from.includes(report.status)) {
        const refused = conflict(input.guildId, input.reportId);
        claimForRecord(key, refused);
        return refused;
      }
      claimForRecord(key, { result: 'applied' });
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
        const refused = conflict(input.guildId, input.reportId);
        claimForRecord(key, refused);
        return refused;
      }
      const row = prepareCase({ ...input.case, guildId: report.guildId });
      claimForRecord(key, { result: 'applied', caseNumber: row.caseNumber });
      cases.push(row);
      caseKeys.set(key, { guildId: row.guildId, caseNumber: row.caseNumber });
      reports[index] = { ...report, status: 'escalated', caseNumber: row.caseNumber };
      return { result: 'applied', caseNumber: row.caseNumber };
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
      if (claimed.has(key)) return undefined;
      const current = killSwitch.get(input.guildId) ?? input.configured;
      if (current !== input.from) {
        const refused = { result: 'conflict' as const, current };
        claimForRecord(key, refused);
        return refused;
      }
      claimForRecord(key, { result: 'applied' });
      killSwitch.set(input.guildId, input.state);
      return { result: 'applied' };
    },

    async openBoostPeriod(guildId, userId) {
      return copy(boosts[openBoostAt(guildId, userId)]);
    },
    async openBoostPeriods(guildId) {
      return copy(boosts.filter((b) => b.guildId === guildId && b.endedAt === null));
    },
    async boostPeriod(guildId, userId, startedAt) {
      return copy(boosts[boostAt(guildId, userId, startedAt)]);
    },
    async startBoostPeriod(key, input) {
      if (claimed.has(key)) return undefined;
      const row: BoostPeriod = copy({ guildId: input.guildId, userId: input.userId, startedAt: input.startedAt, endedAt: null });
      const free =
        openBoostAt(input.guildId, input.userId) === -1 &&
        boostAt(input.guildId, input.userId, input.startedAt) === -1 &&
        !laterBoostExists(input.guildId, input.userId, input.startedAt);
      const result = free ? ({ result: 'written' } as const) : ({ result: 'unchanged' } as const);
      claimForRecord(key, result);
      if (result.result === 'written') {
        capEarlierBoosts(input.guildId, input.userId, input.startedAt);
        boosts.push(row);
      }
      return result;
    },
    async endBoostPeriod(key, input) {
      if (claimed.has(key)) return undefined;
      const index = openBoostAt(input.guildId, input.userId);
      const open = boosts[index];
      const endedAt = copy(input.endedAt);
      const matches = open !== undefined && open.startedAt.getTime() === input.startedAt.getTime();
      const result = matches ? ({ result: 'written' } as const) : ({ result: 'unchanged' } as const);
      claimForRecord(key, result);
      if (open && matches) {
        boosts[index] = { ...open, endedAt };
        if (input.superseded) supersededBoosts.add(boostId(input.guildId, input.userId, input.startedAt));
      }
      return result;
    },
    async reopenBoostPeriod(key, input) {
      if (claimed.has(key)) return undefined;
      const index = boostAt(input.guildId, input.userId, input.startedAt);
      const closed = boosts[index];
      const matches =
        closed !== undefined &&
        closed.endedAt?.getTime() === input.endedAt.getTime() &&
        !supersededBoosts.has(boostId(input.guildId, input.userId, input.startedAt)) &&
        !laterBoostExists(input.guildId, input.userId, input.startedAt) &&
        openBoostAt(input.guildId, input.userId) === -1;
      const result = matches ? ({ result: 'written' } as const) : ({ result: 'unchanged' } as const);
      claimForRecord(key, result);
      if (closed && matches) {
        boosts[index] = { ...closed, endedAt: null };
        capEarlierBoosts(input.guildId, input.userId, input.startedAt);
      }
      return result;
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
