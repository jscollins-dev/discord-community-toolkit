import {
  DRY_RUN_MARKER,
  effectClass,
  planEffects,
  type BotMessage,
  type DiscordPort,
  type DmStatus,
  type Effect,
  type EffectOf,
  type EffectOutcome,
  type EffectStatus,
  type ExecutionMode,
  type ModLogLine,
  type Origin,
  type Plan,
  type ReportRecord,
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
  readonly channelId: Snowflake;
  render(report: ReportRecord): BotMessage;
}

export interface ExecutorDeps {
  readonly discord: DiscordPort;
  readonly store: Store;
  /** Read fresh on every batch so a kill-switch change applies to the very next event. */
  readonly mode: () => Promise<ExecutionMode>;
  /**
   * Renders queue cards from the committed report, not from the text a handler planned before the store decided.
   * Card posts and edits for one report run one at a time and each re-reads the report, so the last edit always shows
   * the latest state (a late "claimed" edit cannot overwrite a resolved card), and a fold refreshes the original
   * card's duplicate count. Without it, the handler's text is used and folds only update the store.
   */
  readonly reportQueue?: ReportQueueRenderer;
}

type QueueEffect = EffectOf<'postReportQueueItem'> | EffectOf<'updateReportQueueItem'>;

/**
 * Carries out effects: the planner decides, this applies, the store remembers what was applied.
 *
 * Claim before apply: an external effect or staff post claims its key first and is applied only by the caller that
 * claimed it, so a replay or a concurrent duplicate is never applied twice (at-most-once; a crash after the claim is
 * not retried). Record effects claim their key inside the store write itself. An effect whose dependsOn was not
 * applied is skipped; a dependency applied by an earlier run of the same batch counts as applied, so a record lost
 * after its action succeeded is written on replay without repeating the action. A DM (notifyUser) is best-effort: its
 * failure is recorded on the case and fails nothing else.
 */
export function createExecutor(deps: ExecutorDeps): Executor {
  // Per-report queue lock, shared by every batch this executor runs.
  const queueLocks = new Map<string, Promise<unknown>>();
  const withReportLock = <T>(guildId: Snowflake, reportId: string, fn: () => Promise<T>): Promise<T> => {
    const lockKey = `${guildId}\u0000${reportId}`;
    const previous = queueLocks.get(lockKey) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => undefined);
    queueLocks.set(lockKey, tail);
    void tail.then(() => {
      if (queueLocks.get(lockKey) === tail) queueLocks.delete(lockKey);
    });
    return next;
  };

  return {
    async execute(effects, origin) {
      const mode = await deps.mode();
      const plan = planEffects(effects, { mode, origin });
      const ctx: ApplyContext = { ...deps, dryRun: mode.dryRun, withReportLock };
      const outcomes: EffectOutcome[] = plan.skipped.map(({ effect, why }) => ({ effect, status: 'skipped', why }));
      const statusOf = new Map<string, EffectStatus>();
      /** Keys whose action happened, in this batch or an earlier run of it. */
      const satisfied = new Set<string>();
      const pending = new Map(plan.run.map((e) => [e.idempotencyKey, e]));

      const runOne = async (effect: Effect): Promise<void> => {
        if (!pending.delete(effect.idempotencyKey)) return;
        // A case records whether its DM went out, so the DM goes first even if the handler listed it later.
        if (effect.kind === 'recordCase' && effect.dmKey !== undefined) {
          const dm = pending.get(effect.dmKey);
          if (dm?.kind === 'notifyUser') await runOne(dm);
        }
        let outcome: EffectOutcome;
        if (effect.dependsOn !== undefined && !satisfied.has(effect.dependsOn)) {
          outcome = { effect, status: 'skipped', why: 'dependency-skipped' };
        } else {
          try {
            outcome = await apply(effect, ctx, statusOf);
          } catch (error) {
            outcome = { effect, status: 'failed', error };
          }
        }
        statusOf.set(effect.idempotencyKey, outcome.status);
        if (outcome.status === 'applied' || outcome.alreadyApplied) satisfied.add(effect.idempotencyKey);
        outcomes.push(outcome);
      };
      for (const effect of plan.run) await runOne(effect);

      const failed = outcomes.flatMap((o) => (o.status === 'failed' ? [{ effect: o.effect, error: o.error }] : []));
      return { ...plan, outcomes, failed };
    },
  };
}

interface ApplyContext extends ExecutorDeps {
  readonly dryRun: boolean;
  withReportLock<T>(guildId: Snowflake, reportId: string, fn: () => Promise<T>): Promise<T>;
}

function dmStatus(statusOf: ReadonlyMap<string, EffectStatus>, dmKey: string | undefined): DmStatus | undefined {
  if (dmKey === undefined) return undefined;
  const status = statusOf.get(dmKey);
  return status === 'applied' ? 'sent' : status === 'failed' ? 'failed' : 'skipped';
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

async function apply(effect: Effect, ctx: ApplyContext, statusOf: ReadonlyMap<string, EffectStatus>): Promise<EffectOutcome> {
  const { discord, store } = ctx;
  const key = effect.idempotencyKey;

  if (effectClass(effect) === 'external' || effectClass(effect) === 'staff-post') {
    const claim = await store.claimEffect(key, effect.kind);
    if (!claim.claimed) return { effect, status: 'duplicate', alreadyApplied: claim.outcome === 'applied' };
    // The Discord result decides the outcome; a later bookkeeping failure is reported but does not change it.
    let failed = false;
    let error: unknown;
    try {
      error = await applyClaimed(effect, ctx);
    } catch (actionError) {
      failed = true;
      error = actionError;
    }
    try {
      await store.completeEffect(key, failed ? 'failed' : 'applied');
    } catch (completionError) {
      if (!failed) error ??= completionError;
    }
    if (failed) return { effect, status: 'failed', error };
    return error === undefined ? { effect, status: 'applied' } : { effect, status: 'applied', error };
  }

  switch (effect.kind) {
    case 'recordCase': {
      const dm = dmStatus(statusOf, effect.dmKey);
      const metadata = dm === undefined ? effect.case.metadata : { ...effect.case.metadata, dm };
      const created = await store.createCase(key, { ...effect.case, metadata, reason: effect.reason });
      // Records claim their key in the same transaction as the write, so a claimed key means it was written.
      if (!created) return { effect, status: 'duplicate', alreadyApplied: true };
      const detail = { caseNumber: created.caseNumber, ...(dm === undefined ? {} : { dm }) };
      return postModLog(discord, effect, effect.modLog, `Case #${created.caseNumber} · ${effect.modLog.summary}`, { detail });
    }
    case 'escalateReport': {
      const result = await store.escalateReport(key, {
        guildId: effect.guildId,
        reportId: effect.reportId,
        from: effect.from,
        case: { ...effect.case, reason: effect.reason },
      });
      // A replay cannot tell whether the earlier run escalated or lost a race, so it satisfies nothing.
      if (!result) return { effect, status: 'duplicate' };
      if (result.result !== 'applied' || result.caseNumber === undefined) return { effect, status: 'refused', detail: result };
      return postModLog(discord, effect, effect.modLog, `Case #${result.caseNumber} · ${effect.modLog.summary}`, { detail: result });
    }
    case 'addCaseNote': {
      const added = await store.addCaseNote(key, { guildId: effect.guildId, caseNumber: effect.caseNumber, authorId: effect.authorId, text: effect.reason });
      return added ? { effect, status: 'applied' } : { effect, status: 'duplicate', alreadyApplied: true };
    }
    case 'submitReport': {
      const result = await store.submitReport(key, { ...effect.report, reason: effect.reason }, effect.policy);
      if (!result) return { effect, status: 'duplicate' };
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
      if (!result) return { effect, status: 'duplicate' };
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
      if (!changed) return { effect, status: 'duplicate', alreadyApplied: true };
      // Without its own line, a note case on the mute posts it.
      return effect.modLog ? postModLog(discord, effect, effect.modLog, effect.modLog.summary, {}) : { effect, status: 'applied' };
    }
    case 'setKillSwitch': {
      const result = await store.setKillSwitch(key, {
        guildId: effect.guildId,
        from: effect.from,
        state: effect.state,
        configured: effect.configured,
        actorId: effect.actorId,
      });
      // A replay cannot tell whether the earlier run applied or lost a race, so it satisfies nothing.
      if (!result) return { effect, status: 'duplicate' };
      return { effect, status: result.result === 'applied' ? 'applied' : 'refused', detail: result };
    }
    default:
      throw new Error(`effect ${effect.kind} has no executor`);
  }
}

/**
 * Applies an external effect or staff post whose key this call claimed. Throws if the action failed; returns an
 * error that came after the action succeeded (bookkeeping), or undefined.
 */
async function applyClaimed(effect: Effect, ctx: ApplyContext): Promise<unknown> {
  const { discord } = ctx;
  switch (effect.kind) {
    case 'deleteMessage':
      return void (await discord.deleteMessage(effect));
    case 'timeoutMember':
      return void (await discord.timeoutMember(effect));
    case 'untimeoutMember':
      return void (await discord.untimeoutMember(effect));
    case 'kickMember':
      return void (await discord.kickMember(effect));
    case 'banMember':
      return void (await discord.banMember(effect));
    case 'unbanMember':
      return void (await discord.unbanMember(effect));
    case 'setSlowmode':
      return void (await discord.setSlowmode(effect));
    case 'setChannelLock':
      return void (await discord.setChannelLock(effect));
    case 'notifyUser':
      return void (await discord.sendDirectMessage({ guildId: effect.guildId, userId: effect.userId, content: effect.text }));
    case 'sendModLog':
      return void (await discord.sendMessage({ channelId: effect.channelId, content: effect.text }));
    case 'postReportQueueItem':
    case 'updateReportQueueItem':
      return ctx.withReportLock(effect.guildId, effect.reportId, () => writeQueueCard(ctx, effect));
    default:
      throw new Error(`effect ${effect.kind} is not external`);
  }
}

const marked = (ctx: ApplyContext, message: BotMessage): BotMessage =>
  ctx.dryRun && !message.content.startsWith(DRY_RUN_MARKER) ? { ...message, content: `${DRY_RUN_MARKER} ${message.content}` } : message;

/**
 * Posts or edits a report's card, inside the report's lock. With a renderer the card shows the committed report;
 * without one, the handler's text. Edits the stored card when there is one, otherwise posts and stores its ID.
 */
async function writeQueueCard(ctx: ApplyContext, effect: QueueEffect): Promise<unknown> {
  const { discord, store } = ctx;
  const report = await store.getReport(effect.guildId, effect.reportId);
  const planned: BotMessage = { content: effect.text, ...(effect.buttons ? { buttons: effect.buttons } : {}) };
  const message = marked(ctx, report && ctx.reportQueue ? ctx.reportQueue.render(report) : planned);
  if (report?.queueMessageId) {
    await discord.editMessage({ channelId: effect.channelId, messageId: report.queueMessageId, ...message });
    return undefined;
  }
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
  const renderer = ctx.reportQueue;
  if (!renderer) return;
  await ctx.withReportLock(guildId, reportId, async () => {
    const report = await ctx.store.getReport(guildId, reportId);
    if (!report?.queueMessageId) return;
    await ctx.discord.editMessage({ channelId: renderer.channelId, messageId: report.queueMessageId, ...marked(ctx, renderer.render(report)) });
  });
}
