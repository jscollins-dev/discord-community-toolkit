import {
  CHANNEL_LOCK_PERMISSIONS,
  DRY_RUN_MARKER,
  effectClass,
  planEffects,
  type BotMessage,
  type CaseMetadata,
  type CaseRecord,
  type ChannelLockEntry,
  type ChannelLockState,
  type ChannelLockStep,
  type ClaimOutcome,
  type DiscordPort,
  type DmStatus,
  type Effect,
  type EffectOf,
  type EffectOutcome,
  type ExecutionMode,
  type ModLogLine,
  type Origin,
  type Plan,
  type RecordResult,
  type ReportRecord,
  type SkipReason,
  type Snowflake,
  type Store,
} from '@dctk/core';

export interface ExecutionResult extends Plan {
  /** One entry per effect: the planner's skips first, then every planned effect in the order it was applied. */
  readonly outcomes: readonly EffectOutcome[];
  readonly failed: readonly { readonly effect: Effect; readonly error: unknown }[];
}

export interface Executor {
  execute(effects: readonly Effect[], origin: Origin): Promise<ExecutionResult>;
}

/** How a report's staff queue card reads, from the stored report. The reports feature provides it. */
export interface ReportQueueRenderer {
  /** Where cards are posted; used to refresh a card after a duplicate report was folded into it. */
  readonly channelId: Snowflake;
  render(report: ReportRecord): BotMessage;
}

export interface ExecutorDeps {
  readonly discord: DiscordPort;
  readonly store: Store;
  /** Read at the start of every batch, and again right before every Discord action and staff post. */
  readonly mode: () => Promise<ExecutionMode>;
  /**
   * Renders every queue card from the committed report, never from the text a handler planned before the store
   * decided. Card writes for one report run one at a time and each re-reads the report, so the last write always
   * shows the latest state, and a fold refreshes the original card's duplicate count.
   */
  readonly reportQueue: ReportQueueRenderer;
  /** Waits between attempts to record an effect's outcome after it ran. Default: 3 attempts, 100 ms then 500 ms. */
  readonly completionRetryDelaysMs?: readonly number[];
}

const COMPLETION_RETRY_DELAYS_MS: readonly number[] = [100, 500];

/**
 * Records an effect's outcome, retrying a few times: after a known Discord success, losing this write would leave
 * the claim at 'claimed', and a replay could not tell that the action happened. Returns the last error if every
 * attempt failed. Runs before dependents, but they do not wait on its success: the action itself is known.
 */
async function completeWithRetry(store: Store, key: string, outcome: ClaimOutcome, delaysMs: readonly number[]): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 1]));
    try {
      await store.completeEffect(key, outcome);
      return undefined;
    } catch (error) {
      lastError = error;
    }
  }
  return lastError ?? new Error('completeEffect failed');
}

/** Thrown by the live kill-switch gate: the action had not started, and does not. */
class Stopped extends Error {
  constructor(readonly why: Extract<SkipReason, 'full-stop' | 'automation-paused'>) {
    super(why);
    this.name = 'Stopped';
  }
}

/** Thrown inside a channel's chain: an unlock with no toolkit lock to undo. */
class NotLocked extends Error {
  /** An earlier release's lock case is there, but says nothing about what it replaced. */
  constructor(readonly priorUnknown?: boolean) {
    super('no toolkit lock on this channel');
    this.name = 'NotLocked';
  }
}

/** A thread or forum post has no permission overwrites to lock: its parent channel does. */
class ThreadTarget extends Error {
  constructor(readonly parentId?: Snowflake) {
    super('the channel is a thread');
    this.name = 'ThreadTarget';
  }
}

/** No card for a report that is not stored: the planned text would show a state the store never had. */
class ReportNotFound extends Error {
  constructor() {
    super('report not found');
    this.name = 'ReportNotFound';
  }
}

/** Runs fn after every earlier fn with the same key has settled. */
function chainOn(locks: Map<string, Promise<unknown>>) {
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  };
}

interface SharedState {
  readonly chainReport: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  readonly chainChannel: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

interface ApplyContext extends ExecutorDeps, SharedState {
  readonly dryRun: boolean;
  /** Throws Stopped if the kill switch now stops new actions. Call right before the Discord call. */
  readonly gate: () => Promise<void>;
  /** What @everyone held before each channel lock in this batch, by the lock's key, for its case. */
  readonly lockStates: Map<string, ChannelLockState>;
  /** What staff should know about a channel lock or unlock in this batch, by its key, for its mod-log line. */
  readonly lockNotes: Map<string, readonly string[]>;
  /** How each DM in this batch went (this run or, on replay, the first run), by its key. */
  readonly dmResults: Map<string, DmStatus>;
}

/**
 * Carries out effects: the planner decides, this applies, the store remembers what was applied.
 *
 * - Claim before apply: an external effect or staff post claims its key first and is applied only by the caller that
 *   claimed it (at-most-once; a crash after the claim is not retried). Record effects claim their key inside the
 *   store write itself, together with their result.
 * - Live kill switch: right before each Discord action or staff post (after its claim and any queue or channel
 *   wait, with no await in between) the mode is read again; full-stop, or pause-automation for automated batches,
 *   stops it there. Bookkeeping for an action already taken (its case and that case's mod-log line) still runs.
 * - Dependencies: an effect runs only if its dependsOn was applied, in this batch or an earlier run of it. A replayed
 *   record returns its original result: applied satisfies dependents, refused keeps them blocked. Exception: a
 *   replayed boost start satisfies nothing, so a thank-you posts only from the run that opened the period.
 * - DMs are best-effort: a failure is recorded on the case (metadata.dm) and fails nothing else.
 */
export function createExecutor(deps: ExecutorDeps): Executor {
  const shared: SharedState = {
    chainReport: chainOn(new Map()),
    chainChannel: chainOn(new Map()),
  };

  return {
    async execute(effects, origin) {
      const mode = await deps.mode();
      const plan = planEffects(effects, { mode, origin });
      const gate = async () => {
        const live = await deps.mode();
        if (live.killSwitch === 'full-stop') throw new Stopped('full-stop');
        if (live.killSwitch === 'pause-automation' && origin === 'automated') throw new Stopped('automation-paused');
      };
      const ctx: ApplyContext = { ...deps, ...shared, dryRun: mode.dryRun, gate, lockStates: new Map(), lockNotes: new Map(), dmResults: new Map() };
      const outcomes: EffectOutcome[] = plan.skipped.map(({ effect, why }) => ({ effect, status: 'skipped', why }));
      /** Keys whose action happened, in this batch or an earlier run of it. */
      const satisfied = new Set<string>();
      const pending = new Map(plan.run.map((e) => [e.idempotencyKey, e]));
      /** The case each DM reports on, by the DM's key. */
      const caseOfDm = new Map<string, EffectOf<'recordCase'>>();
      for (const e of plan.run) if (e.kind === 'recordCase' && e.dmKey !== undefined) caseOfDm.set(e.dmKey, e);
      /** Cases written or found in this batch, by their key. */
      const casesByKey = new Map<string, { guildId: Snowflake; caseNumber: number }>();

      /** Writes a DM's outcome onto its case once both exist: a warn's DM after its case, or a replayed DM. */
      const recordDmOnCase = async (dm: Effect, outcome: EffectOutcome): Promise<EffectOutcome> => {
        const status = ctx.dmResults.get(dm.idempotencyKey);
        const caseEffect = caseOfDm.get(dm.idempotencyKey);
        if (!status || !caseEffect) return outcome;
        try {
          let at = casesByKey.get(caseEffect.idempotencyKey);
          if (!at) {
            // Not written in this batch (yet, or ever): find it by key. Absent means the DM went first and the
            // case, written later, carries the status itself.
            const found = await deps.store.caseByKey(caseEffect.idempotencyKey);
            if (found) at = { guildId: found.guildId, caseNumber: found.caseNumber };
          }
          if (at) await deps.store.setCaseDm(at.guildId, at.caseNumber, status);
          return outcome;
        } catch (error) {
          // The DM is not resent; a later replay of the batch retries this write (the DM's claim says how it went).
          return { ...outcome, error: outcome.error ?? error };
        }
      };

      const runOne = async (effect: Effect): Promise<void> => {
        if (!pending.delete(effect.idempotencyKey)) return;
        // A case records whether its DM went out, so the DM goes first even if the handler listed it later; unless
        // the DM depends on the case (a warn tells the member its number): then the DM's outcome is written onto
        // the case after it runs.
        if (effect.kind === 'recordCase' && effect.dmKey !== undefined) {
          const dm = pending.get(effect.dmKey);
          if (dm?.kind === 'notifyUser' && dm.dependsOn !== effect.idempotencyKey) await runOne(dm);
        }
        let outcome: EffectOutcome;
        if (effect.dependsOn !== undefined && !satisfied.has(effect.dependsOn)) {
          outcome = { effect, status: 'skipped', why: 'dependency-skipped' };
        } else {
          try {
            outcome = await apply(effect, ctx);
          } catch (error) {
            outcome = { effect, status: 'failed', error };
          }
        }
        if (outcome.status === 'applied' || outcome.alreadyApplied) satisfied.add(effect.idempotencyKey);
        if (effect.kind === 'recordCase') {
          const number = caseNumberOf(outcome);
          if (number !== undefined) casesByKey.set(effect.idempotencyKey, { guildId: effect.case.guildId, caseNumber: number });
        }
        if (effect.kind === 'notifyUser') outcome = await recordDmOnCase(effect, outcome);
        outcomes.push(outcome);
      };
      for (const effect of plan.run) await runOne(effect);

      const failed = outcomes.flatMap((o) => (o.status === 'failed' ? [{ effect: o.effect, error: o.error }] : []));
      return { ...plan, outcomes, failed };
    },
  };
}

function caseNumberOf(outcome: EffectOutcome): number | undefined {
  const detail = outcome.detail;
  return detail && 'caseNumber' in detail && typeof detail.caseNumber === 'number' ? detail.caseNumber : undefined;
}

/** A replayed record: its original result decides whether dependents may run. */
async function replayedRecord(effect: Effect, store: Store): Promise<EffectOutcome> {
  const result = await store.recordResult(effect.idempotencyKey);
  if (!result) return { effect, status: 'duplicate' };
  const detail = detailOf(result);
  return { effect, status: 'duplicate', alreadyApplied: recordApplied(result), ...(detail ? { detail } : {}) };
}

function recordApplied(result: RecordResult): boolean {
  return result.result === 'written' || result.result === 'applied' || result.result === 'created';
}

function detailOf(result: RecordResult): EffectOutcome['detail'] {
  if (result.result === 'written') return 'caseNumber' in result && result.caseNumber !== undefined ? { caseNumber: result.caseNumber } : undefined;
  return result;
}

const LOCK_KEY = 'lockReplaced.';

/** Marks a lock case whose prior state is in the store's channel lock, not only on the case. */
const LOCK_STORED = 'lockStored';

/** A lock case also keeps what @everyone held, flat, as releases without a stored channel lock did. */
function lockMetadata(state: ChannelLockState): CaseMetadata {
  return { ...Object.fromEntries(CHANNEL_LOCK_PERMISSIONS.map((p) => [LOCK_KEY + p, state[p]])), [LOCK_STORED]: true };
}

function lockStateOf(lockCase: CaseRecord): ChannelLockState | undefined {
  const entries = CHANNEL_LOCK_PERMISSIONS.map((p) => [p, lockCase.metadata[LOCK_KEY + p]] as const);
  if (!entries.every(([, v]) => v === 'allow' || v === 'deny' || v === 'inherit')) return undefined;
  return Object.fromEntries(entries) as ChannelLockState;
}

/**
 * A lock taken before channel locks were stored: it changed only @everyone, and only its cases say what that held.
 * Looks at the lock cases since the last unlock. A case marked LOCK_STORED ends the search: with nothing stored, that
 * lock was already undone. A later lock in such a release could record the first lock's own deny, so the oldest
 * recorded state is the one to use. `priorUnknown`: the oldest of those cases recorded nothing, so the state from
 * before the first lock is missing and any later one may not be it. Cases up to `closedThrough` were already unlocked.
 * `newest` is the latest such case. Undefined when there is no such lock.
 */
async function caseOnlyLock(
  store: Store,
  guildId: Snowflake,
  channelId: Snowflake,
  closedThrough = 0,
): Promise<{ readonly entries?: readonly ChannelLockEntry[]; readonly priorUnknown: boolean; readonly newest: number } | undefined> {
  let before: ChannelLockState | undefined;
  let oldest: CaseRecord | undefined;
  let next = await store.latestChannelCase(guildId, channelId, ['lock', 'unlock']);
  const newest = next?.caseNumber ?? 0;
  while (next?.type === 'lock' && next.metadata[LOCK_STORED] !== true && next.caseNumber > closedThrough) {
    oldest = next;
    before = lockStateOf(next) ?? before;
    next = await store.latestChannelCase(guildId, channelId, ['lock', 'unlock'], oldest.caseNumber);
    // A store that ignored the bound would return the same case forever.
    if (next && next.caseNumber >= oldest.caseNumber) break;
  }
  if (!oldest) return undefined;
  if (!before) return { priorUnknown: true, newest };
  const priorUnknown = !lockStateOf(oldest);
  return { entries: [{ id: guildId, type: 'role', lockTo: 'deny', existed: true, before, ...(priorUnknown ? { priorUnknown } : {}) }], priorUnknown, newest };
}

/**
 * Saved in place of a lock once an unlock has undone one that only its cases describe: they stay the latest if the
 * unlock's own case is never written, and must not be replayed.
 */
function closedLock(guildId: Snowflake, closedThroughCase: number): ChannelLockEntry {
  const before = Object.fromEntries(CHANNEL_LOCK_PERMISSIONS.map((p) => [p, 'inherit'])) as ChannelLockState;
  return { id: guildId, type: 'role', lockTo: 'deny', existed: true, before, closedThroughCase };
}

/**
 * Writes one group of overwrites at a time. Every write in a group is tried, so as much as possible is done; if one
 * failed, the groups after it are left alone and the first error is thrown.
 */
async function inGroups<E extends ChannelLockEntry>(groups: readonly (readonly E[])[], write: (entry: E) => Promise<void>): Promise<void> {
  for (const group of groups) {
    const errors: unknown[] = [];
    for (const entry of group) {
      try {
        await write(entry);
      } catch (error) {
        // The kill switch stops the writes that are left, this group included.
        if (error instanceof Stopped) throw error;
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }
}

/** Posts the mod-log line a record carries. The record is already stored, so a failed post is reported, not undone. */
async function postModLog(
  discord: DiscordPort,
  effect: Effect,
  modLog: ModLogLine,
  content: string,
  done: Omit<EffectOutcome, 'effect' | 'status' | 'error'>,
): Promise<EffectOutcome> {
  try {
    await discord.sendMessage({ channelId: modLog.channelId, content });
  } catch (error) {
    return { effect, status: 'applied', ...done, error };
  }
  return { effect, status: 'applied', ...done };
}

type ClaimedResult = { readonly status: 'applied'; readonly error?: unknown } | { readonly status: 'failed'; readonly error: unknown } | Stopped | NotLocked | ThreadTarget;

async function apply(effect: Effect, ctx: ApplyContext): Promise<EffectOutcome> {
  const { discord, store } = ctx;
  const key = effect.idempotencyKey;

  if (effectClass(effect) === 'external' || effectClass(effect) === 'staff-post') {
    // Cheap early check, so a batch that is already stopped does not use up its keys.
    try {
      await ctx.gate();
    } catch (error) {
      if (error instanceof Stopped) return { effect, status: 'skipped', why: error.why };
      throw error;
    }
    const claim = await store.claimEffect(key, effect.kind);
    if (!claim.claimed) {
      // Only a DM known to have gone out updates its case on replay. A 'failed' claim may be a send Discord refused
      // or a DM stopped by the kill switch before Discord was called; the first run already recorded which
      // ('failed' or 'skipped'), so a replay leaves it. Known limitation: a refused DM whose first case write also
      // failed (setCaseDm, or the case itself when the DM went first) is left labelled 'skipped' on its case. Only
      // the label is wrong; the DM is never resent.
      if (effect.kind === 'notifyUser' && claim.outcome === 'applied') ctx.dmResults.set(key, 'sent');
      return { effect, status: 'duplicate', alreadyApplied: claim.outcome === 'applied' };
    }
    let result: ClaimedResult;
    try {
      const error = await applyClaimed(effect, ctx);
      result = error === undefined ? { status: 'applied' } : { status: 'applied', error };
    } catch (error) {
      result = error instanceof Stopped || error instanceof NotLocked || error instanceof ThreadTarget ? error : { status: 'failed', error };
    }
    const applied = !(result instanceof Error) && result.status === 'applied';
    // A stopped or refused effect never reached Discord; its key stays used ('failed'), so a replay does not run it.
    const completionError = await completeWithRetry(store, key, applied ? 'applied' : 'failed', ctx.completionRetryDelaysMs ?? COMPLETION_RETRY_DELAYS_MS);
    if (effect.kind === 'notifyUser' && !(result instanceof Error)) ctx.dmResults.set(key, applied ? 'sent' : 'failed');
    if (result instanceof Stopped) return { effect, status: 'skipped', why: result.why };
    if (result instanceof NotLocked) {
      return { effect, status: 'refused', detail: { result: 'not-locked', ...(result.priorUnknown ? { priorUnknown: true } : {}) } };
    }
    if (result instanceof ThreadTarget) {
      return { effect, status: 'refused', detail: { result: 'thread', ...(result.parentId ? { parentId: result.parentId } : {}) } };
    }
    if (result.status === 'failed') return { effect, status: 'failed', error: result.error };
    // Still unrecorded: the claim stays 'claimed', the action is never reissued, and listUnfinishedClaims shows it.
    const error = result.error ?? completionError;
    const notes = ctx.lockNotes.get(key);
    return { effect, status: 'applied', ...(error === undefined ? {} : { error }), ...(notes?.length ? { notes } : {}) };
  }

  switch (effect.kind) {
    case 'recordCase': {
      const dm = effect.dmKey === undefined ? undefined : (ctx.dmResults.get(effect.dmKey) ?? 'skipped');
      const lockState = effect.dependsOn === undefined ? undefined : ctx.lockStates.get(effect.dependsOn);
      const metadata: CaseMetadata = {
        ...effect.case.metadata,
        ...(dm === undefined ? {} : { dm }),
        ...(lockState ? lockMetadata(lockState) : {}),
      };
      const created = await store.createCase(key, { ...effect.case, metadata, reason: effect.reason });
      if (!created) return replayedRecord(effect, store);
      const detail = { caseNumber: created.caseNumber, ...(dm === undefined ? {} : { dm }) };
      const notes = effect.dependsOn === undefined ? [] : (ctx.lockNotes.get(effect.dependsOn) ?? []);
      const line = [`Case #${created.caseNumber} · ${effect.modLog.summary}`, ...notes].join('\n');
      return postModLog(discord, effect, effect.modLog, line, { detail });
    }
    case 'escalateReport': {
      const result = await store.escalateReport(key, {
        guildId: effect.guildId,
        reportId: effect.reportId,
        from: effect.from,
        case: { ...effect.case, reason: effect.reason },
      });
      if (!result) return replayedRecord(effect, store);
      if (result.result !== 'applied' || result.caseNumber === undefined) return { effect, status: 'refused', detail: result };
      return postModLog(discord, effect, effect.modLog, `Case #${result.caseNumber} · ${effect.modLog.summary}`, { detail: result });
    }
    case 'addCaseNote': {
      const added = await store.addCaseNote(key, { guildId: effect.guildId, caseNumber: effect.caseNumber, authorId: effect.authorId, text: effect.reason });
      return added ? { effect, status: 'applied' } : replayedRecord(effect, store);
    }
    case 'submitReport': {
      const result = await store.submitReport(key, { ...effect.report, reason: effect.reason }, effect.policy);
      if (!result) return replayedRecord(effect, store);
      if (result.result === 'created') return { effect, status: 'applied', detail: result };
      // A folded, cooled-down or muted report gets no card of its own (dependents skip).
      if (result.result === 'folded') {
        try {
          await refreshQueueCard(ctx, effect.report.guildId, result.into);
        } catch (error) {
          return { effect, status: 'refused', detail: result, error };
        }
      }
      return { effect, status: 'refused', detail: result };
    }
    case 'transitionReport': {
      const result = await store.transitionReport(key, {
        guildId: effect.guildId,
        reportId: effect.reportId,
        from: effect.from,
        to: effect.to,
        actorId: effect.actorId,
        reason: effect.reason,
      });
      if (!result) return replayedRecord(effect, store);
      return { effect, status: result.result === 'applied' ? 'applied' : 'refused', detail: result };
    }
    case 'muteReportIntake': {
      const changed = await store.setReportIntakeMuted(key, {
        guildId: effect.guildId,
        userId: effect.userId,
        muted: effect.muted,
        actorId: effect.actorId,
        reason: effect.reason,
      });
      if (!changed) return replayedRecord(effect, store);
      // Without its own line, a note case on the mute posts it.
      return effect.modLog ? postModLog(discord, effect, effect.modLog, effect.modLog.summary, {}) : { effect, status: 'applied' };
    }
    case 'startBoostPeriod':
    case 'endBoostPeriod':
    case 'reopenBoostPeriod': {
      const period = { guildId: effect.guildId, userId: effect.userId, startedAt: effect.startedAt };
      const result =
        effect.kind === 'startBoostPeriod'
          ? await store.startBoostPeriod(key, period)
          : effect.kind === 'endBoostPeriod'
            ? await store.endBoostPeriod(key, { ...period, endedAt: effect.endedAt, ...(effect.superseded ? { superseded: true } : {}) })
            : await store.reopenBoostPeriod(key, { ...period, endedAt: effect.endedAt });
      if (!result) {
        // A period opened by an earlier run (live, dry-run, or a replay of this batch) never authorizes a thank-you:
        // only the run that opens it may post. A replayed end still lets the restart that depends on it open, and a
        // reopen is never thanked.
        const replayed = await replayedRecord(effect, store);
        return effect.kind === 'startBoostPeriod' ? { ...replayed, alreadyApplied: false } : replayed;
      }
      // unchanged: already open (or no longer open), so a thank-you that depends on it is not posted.
      return result.result === 'written' ? { effect, status: 'applied' } : { effect, status: 'refused', detail: result };
    }
    case 'setKillSwitch': {
      const result = await store.setKillSwitch(key, {
        guildId: effect.guildId,
        from: effect.from,
        state: effect.state,
        configured: effect.configured,
        actorId: effect.actorId,
      });
      if (!result) return replayedRecord(effect, store);
      return { effect, status: result.result === 'applied' ? 'applied' : 'refused', detail: result };
    }
    default:
      throw new Error(`effect ${effect.kind} has no executor`);
  }
}

/**
 * Applies an external effect or staff post whose key this call claimed. Every Discord call is preceded directly by
 * the live gate (no await in between). Throws Stopped or NotLocked when it did not act, any other error when the
 * action failed; returns an error that came after the action succeeded (bookkeeping), or undefined.
 */
async function applyClaimed(effect: Effect, ctx: ApplyContext): Promise<unknown> {
  const { discord, gate } = ctx;
  switch (effect.kind) {
    case 'deleteMessage':
      await gate();
      return void (await discord.deleteMessage(effect));
    case 'timeoutMember':
      await gate();
      return void (await discord.timeoutMember(effect));
    case 'untimeoutMember':
      await gate();
      return void (await discord.untimeoutMember(effect));
    case 'kickMember':
      await gate();
      return void (await discord.kickMember(effect));
    case 'banMember':
      await gate();
      return void (await discord.banMember(effect));
    case 'unbanMember':
      await gate();
      return void (await discord.unbanMember(effect));
    case 'setSlowmode':
      await gate();
      return void (await discord.setSlowmode(effect));
    case 'setChannelLock':
      return ctx.chainChannel(`${effect.guildId}\u0000${effect.channelId}`, () => applyChannelLock(effect, ctx));
    case 'notifyUser':
      await gate();
      return void (await discord.sendDirectMessage({ guildId: effect.guildId, userId: effect.userId, content: effect.text }));
    case 'sendModLog':
    case 'sendChannelMessage':
      await gate();
      return void (await discord.sendMessage({ channelId: effect.channelId, content: effect.text }));
    case 'postReportQueueItem':
    case 'updateReportQueueItem':
      return ctx.chainReport(`${effect.guildId}\u0000${effect.reportId}`, () => writeQueueCard(ctx, effect));
    default:
      throw new Error(`effect ${effect.kind} is not external`);
  }
}

const PRIOR_UNKNOWN_NOTE =
  'An earlier lock did not record what @everyone held before it, so what /unlock puts back on @everyone may not be the original (a posting deny may stay). Check it by hand.';
const UNSYNCED_NOTE =
  "This channel's permissions matched its category's before the lock and do not now. The bot does not sync it: check the channel's settings.";

/**
 * Locks or unlocks a channel, one operation per channel at a time. The queue is in this process: the toolkit assumes
 * one bot process runs the executor for a guild, and two sharing a database could lose a lock's stored state.
 *
 * A lock saves what it is about to change, then writes: the bot's and the exempt roles' allows first (so neither is
 * shut out by the denies), then the denies. Locking a locked channel keeps the state from before the first lock and
 * adds any overwrite that has allowed posting since. An unlock restores in the reverse order and forgets the lock
 * only once every overwrite is back, so a lock or unlock that fails partway can be run again or undone. The kill
 * switch is read again before every write.
 */
async function applyChannelLock(effect: EffectOf<'setChannelLock'>, ctx: ApplyContext): Promise<undefined> {
  const { discord, store } = ctx;
  const { guildId, channelId, reason } = effect;
  const channel = await discord.describeChannel({ guildId, channelId });
  if (channel.thread) throw new ThreadTarget(channel.parentId);
  const saved = await store.getChannelLock(guildId, channelId);
  const closedThrough = saved?.find((e) => e.closedThroughCase !== undefined)?.closedThroughCase;
  const stored = closedThrough === undefined ? saved : undefined;
  const fromCases = stored ? undefined : await caseOnlyLock(store, guildId, channelId, closedThrough);
  const held = stored ?? fromCases?.entries;

  let writes = 0;
  const beforeWrite = async () => {
    await ctx.gate();
    writes++;
  };
  const at = ({ id, type }: ChannelLockEntry) => ({ guildId, channelId, reason, id, type, beforeWrite });
  const group = <E extends ChannelLockEntry>(entries: readonly E[], lockTo: E['lockTo']) => entries.filter((e) => e.lockTo === lockTo);
  /** A stop after a write leaves the channel part-way, which is a failure to report, not a skipped command. */
  const stoppedPartway = (error: unknown) =>
    error instanceof Stopped && writes > 0 ? new Error(`the kill switch stopped the channel ${effect.locked ? 'lock' : 'unlock'} part-way`) : error;

  if (!effect.locked) {
    if (!held) throw new NotLocked(fromCases?.priorUnknown);
    // Read before any write: lock cases that would still look open once the saved lock is gone.
    const replayable = stored ? await caseOnlyLock(store, guildId, channelId) : fromCases;
    try {
      await inGroups([group(held, 'deny'), group(held, 'allow').reverse()], (e) =>
        discord.setChannelOverwrite({ ...at(e), permissions: e.before, restore: true, existed: e.existed }),
      );
    } catch (error) {
      throw stoppedPartway(error);
    }
    if (replayable) await store.saveChannelLock(guildId, channelId, [closedLock(guildId, replayable.newest)]);
    else await store.deleteChannelLock(guildId, channelId);
    const everyone = held.find((e) => e.id === guildId);
    const notes: string[] = [];
    if (everyone?.priorUnknown) notes.push(PRIOR_UNKNOWN_NOTE);
    if (everyone?.synced) {
      // The unlock is done; a failed look must not turn it into a failure.
      const after = await discord.describeChannel({ guildId, channelId }).catch(() => undefined);
      if (!after || after.thread || after.synced === undefined) notes.push("Could not check whether this channel's permissions still match its category's.");
      else if (!after.synced) notes.push(UNSYNCED_NOTE);
    }
    ctx.lockNotes.set(effect.idempotencyKey, notes);
    return undefined;
  }

  const plan = await discord.planChannelLock({ guildId, channelId, exemptRoleIds: effect.exemptRoleIds });
  const added = plan
    .filter((p) => !held?.some((h) => h.id === p.id))
    .map(({ set, ...entry }): ChannelLockEntry => {
      if (entry.id !== guildId) return entry;
      const priorUnknown = fromCases?.priorUnknown === true && CHANNEL_LOCK_PERMISSIONS.some((p) => entry.before[p] === 'deny');
      return { ...entry, ...(channel.synced ? { synced: true } : {}), ...(priorUnknown ? { priorUnknown } : {}) };
    });
  const merged = [...(held ?? []), ...added];
  await store.saveChannelLock(guildId, channelId, merged);
  try {
    await inGroups<ChannelLockStep>([group(plan, 'allow'), group(plan, 'deny')], (e) =>
      discord.setChannelOverwrite({ ...at(e), permissions: e.set, restore: false }),
    );
  } catch (error) {
    // Nothing was written to Discord: keep no record of a lock that did not start.
    if (error instanceof Stopped && writes === 0) {
      if (saved) await store.saveChannelLock(guildId, channelId, saved);
      else await store.deleteChannelLock(guildId, channelId);
    }
    throw stoppedPartway(error);
  }
  const everyone = merged.find((e) => e.id === guildId);
  if (everyone) ctx.lockStates.set(effect.idempotencyKey, everyone.before);
  if (everyone?.priorUnknown) ctx.lockNotes.set(effect.idempotencyKey, [PRIOR_UNKNOWN_NOTE]);
  return undefined;
}

const marked = (ctx: ApplyContext, message: BotMessage): BotMessage =>
  ctx.dryRun && !message.content.startsWith(DRY_RUN_MARKER) ? { ...message, content: `${DRY_RUN_MARKER} ${message.content}` } : message;

/**
 * Posts or edits a report's card, inside the report's lock, rendered from the committed report. Edits the stored
 * card when there is one, otherwise posts and stores its ID.
 */
async function writeQueueCard(ctx: ApplyContext, effect: EffectOf<'postReportQueueItem'> | EffectOf<'updateReportQueueItem'>): Promise<unknown> {
  const { discord, store } = ctx;
  const report = await store.getReport(effect.guildId, effect.reportId);
  if (!report) throw new ReportNotFound();
  const message = marked(ctx, ctx.reportQueue.render(report));
  if (report.queueMessageId) {
    await ctx.gate();
    await discord.editMessage({ channelId: effect.channelId, messageId: report.queueMessageId, ...message });
    return undefined;
  }
  await ctx.gate();
  const { messageId } = await discord.sendMessage({ channelId: effect.channelId, ...message });
  // The card is out; storing its ID is bookkeeping, so a failure is reported without undoing the post.
  try {
    await store.setReportQueueMessage(effect.guildId, effect.reportId, messageId);
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Re-renders a report's card from the stored report, inside its lock (after a duplicate was folded into it). */
async function refreshQueueCard(ctx: ApplyContext, guildId: Snowflake, reportId: string): Promise<void> {
  await ctx.chainReport(`${guildId}\u0000${reportId}`, async () => {
    const report = await ctx.store.getReport(guildId, reportId);
    if (!report?.queueMessageId) return;
    await ctx.discord.editMessage({ channelId: ctx.reportQueue.channelId, messageId: report.queueMessageId, ...marked(ctx, ctx.reportQueue.render(report)) });
  });
}
