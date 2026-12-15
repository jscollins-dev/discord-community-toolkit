import { componentCustomId, planEffects, readPortOf, type Effect, type ExecutionMode, type HandlerResult, type Origin } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import { describe, expect, it } from 'vitest';
import { at, component, config, ids, memberActor, reportCommand } from './fixtures.js';
import {
  ACKNOWLEDGED,
  COMPONENT_IDS,
  COOLDOWN,
  handleReportCommand,
  handleReportComponent,
  MAX_REPORT_REASON,
  MAX_STAFF_REASON,
  MUTED,
  NOT_STAFF,
  queueText,
  REASON_FIELD,
  REASON_REQUIRED,
  reportCommands,
  type ReportsConfig,
} from './index.js';

// ---------------------------------------------------------------------------------------------------------------
// A stand-in for the executor: plans with the core planner, skips an effect whose dependency did not apply, and
// applies records through the memory store's claim-based writes. External effects and posts are only claimed. As
// in the real executor, a replayed key whose earlier run applied still satisfies its dependents.

type Status = 'applied' | 'refused' | 'duplicate' | 'duplicate-applied' | 'skipped';
const satisfies = (status: Status | undefined) => status === 'applied' || status === 'duplicate-applied';
const NORMAL: ExecutionMode = { killSwitch: 'normal', dryRun: false };

async function execute(store: MemoryStore, effects: readonly Effect[], mode: ExecutionMode = NORMAL, origin: Origin = 'manual') {
  const plan = planEffects(effects, { mode, origin });
  const status = new Map<string, Status>();
  const details = new Map<string, unknown>();
  for (const effect of plan.run) {
    if (effect.dependsOn !== undefined && !satisfies(status.get(effect.dependsOn))) {
      status.set(effect.idempotencyKey, 'skipped');
      continue;
    }
    const [result, detail] = await apply(store, effect);
    status.set(effect.idempotencyKey, result);
    details.set(effect.idempotencyKey, detail);
  }
  const applied = plan.run.filter((e) => status.get(e.idempotencyKey) === 'applied');
  return { plan, status, details, applied };
}

async function apply(store: MemoryStore, e: Effect): Promise<[Status, unknown?]> {
  const key = e.idempotencyKey;
  const done = (ok: boolean): [Status] => [ok ? 'applied' : 'duplicate'];
  switch (e.kind) {
    case 'recordCase': {
      const r = await store.createCase(key, { ...e.case, reason: e.reason });
      return r ? ['applied', r] : ['duplicate'];
    }
    case 'addCaseNote':
      return done(await store.addCaseNote(key, { guildId: e.guildId, caseNumber: e.caseNumber, authorId: e.authorId, text: e.reason }));
    case 'setKillSwitch': {
      const r = await store.setKillSwitch(key, { guildId: e.guildId, from: e.from, state: e.state, configured: e.configured, actorId: e.actorId });
      return r ? [r.result === 'applied' ? 'applied' : 'refused', r] : ['duplicate'];
    }
    case 'submitReport': {
      const r = await store.submitReport(key, { ...e.report, reason: e.reason }, e.policy);
      return r ? [r.result === 'created' ? 'applied' : 'refused', r] : ['duplicate'];
    }
    case 'transitionReport': {
      const r = await store.transitionReport(key, { guildId: e.guildId, reportId: e.reportId, from: e.from, to: e.to, actorId: e.actorId, reason: e.reason });
      return r ? [r.result === 'applied' ? 'applied' : 'refused', r] : ['duplicate'];
    }
    case 'escalateReport': {
      const r = await store.escalateReport(key, { guildId: e.guildId, reportId: e.reportId, from: e.from, case: { ...e.case, reason: e.reason } });
      return r ? [r.result === 'applied' ? 'applied' : 'refused', r] : ['duplicate'];
    }
    case 'muteReportIntake':
      return done(await store.setReportIntakeMuted(key, { guildId: e.guildId, userId: e.userId, muted: e.muted, actorId: e.actorId, reason: e.reason }));
    default: {
      const claim = await store.claimEffect(key, e.kind);
      if (!claim.claimed) return [claim.outcome === 'applied' ? 'duplicate-applied' : 'duplicate'];
      await store.completeEffect(key, 'applied');
      return ['applied'];
    }
  }
}

/** A memory store whose clock the test moves, so report times match the interactions'. */
function world() {
  let clock = at(0);
  const store = createMemoryStore({ now: () => clock });
  const ctx = (cfg: ReportsConfig = config) => ({ config: cfg, clock: { now: () => clock }, read: readPortOf(store) });
  return {
    store,
    setTime: (date: Date) => (clock = date),
    command: async (event: Parameters<typeof handleReportCommand>[0], cfg?: ReportsConfig) => {
      clock = event.createdAt;
      return (await handleReportCommand(event, ctx(cfg))) as HandlerResult;
    },
    component: async (event: Parameters<typeof handleReportComponent>[0], cfg?: ReportsConfig) => (await handleReportComponent(event, ctx(cfg))) as HandlerResult,
  };
}

const report = (id: string, extra: Parameters<typeof reportCommand>[2] = {}, options: Record<string, string> = {}) =>
  reportCommand(id, { user: ids.reported, reason: 'Posted a fake giveaway link', ...options }, extra);

/** Files a report and executes it, returning the world with the report stored. */
async function filed(w = world(), id = 'report-1') {
  const result = await w.command(report(id));
  await execute(w.store, result.effects);
  return w;
}

describe('/report intake', () => {
  it('is open to every member and answers with a plain acknowledgement', async () => {
    expect(reportCommands.find((c) => c.name === 'report')?.access).toBe('everyone');
    const w = world();
    const result = await w.command(report('report-1', {}, { message_link: `https://discord.com/channels/${ids.guild}/${ids.channel}/100000000000000100` }));
    expect(result.reply).toEqual({ content: ACKNOWLEDGED, ephemeral: true });
    expect(result.reply?.content).not.toMatch(/will|action|outcome|ban|punish/i);
    expect(result.effects.map((e) => e.kind)).toEqual(['submitReport', 'postReportQueueItem']);
    expect(result.effects[1]).toMatchObject({ dependsOn: 'report-1:report', channelId: ids.reports, reportId: 'report-1' });

    const { applied } = await execute(w.store, result.effects);
    expect(applied).toHaveLength(2);
    expect(w.store.reports()).toMatchObject([{ reportId: 'report-1', status: 'open', reason: 'Posted a fake giveaway link' }]);
  });

  it('puts reporter, reported member, reason, link, time, status and the four buttons on the queue item', async () => {
    const link = `https://discord.com/channels/${ids.guild}/${ids.channel}/100000000000000100`;
    const result = await world().command(report('report-1', {}, { message_link: link }));
    const item = result.effects[1];
    if (item?.kind !== 'postReportQueueItem') throw new Error('no queue item');
    for (const part of [ids.reporter, ids.reported, 'Posted a fake giveaway link', link, '<t:', 'Open']) expect(item.text).toContain(part);
    expect(item.buttons?.map((b) => b.label)).toEqual(['Claim', 'Resolve', 'Dismiss', 'Escalate to case']);
  });

  it('refuses links to other servers, self-reports and empty reasons', async () => {
    const w = world();
    for (const event of [
      report('r', {}, { message_link: 'https://discord.com/channels/100000000000000777/100000000000000010/100000000000000100' }),
      report('r', {}, { message_link: 'https://example.com/x' }),
      reportCommand('r', { user: ids.reporter, reason: 'me' }),
      reportCommand('r', { user: ids.reported, reason: '   ' }),
    ]) {
      expect((await w.command(event)).effects).toEqual([]);
    }
  });

  it('refuses a reporter whose intake is muted, and the store refuses too', async () => {
    const w = world();
    await w.store.setReportIntakeMuted('seed', { guildId: ids.guild, userId: ids.reporter, muted: true, actorId: ids.moderator, reason: 'spam reports' });
    expect(await w.command(report('report-1'))).toEqual({ effects: [], reply: { content: MUTED, ephemeral: true } });
  });

  it('applies the per-reporter cooldown', async () => {
    const w = await filed();
    const soon = await w.command(report('report-2', { createdAt: at(299) }, { user: '100000000000000201' }));
    expect(soon).toEqual({ effects: [], reply: { content: COOLDOWN, ephemeral: true } });
    const later = await w.command(report('report-3', { createdAt: at(301) }, { user: '100000000000000201' }));
    expect(later.reply?.content).toBe(ACKNOWLEDGED);
    expect((await execute(w.store, later.effects)).applied).toHaveLength(2);
  });

  it('the store rechecks the cooldown when two reports race past the handler', async () => {
    const w = world();
    const a = await w.command(report('report-1'));
    const b = await w.command(report('report-2', {}, { user: '100000000000000201' }));
    await execute(w.store, a.effects);
    const second = await execute(w.store, b.effects);
    expect(second.details.get('report-2:report')).toEqual({ result: 'cooldown' });
    expect(second.status.get('report-2:queue')).toBe('skipped');
    expect(w.store.reports()).toHaveLength(1);
  });

  it('collapses a duplicate on the same member into the open report: no second queue item, the count goes up', async () => {
    const w = await filed();
    const dup = await w.command(report('report-2', { actor: memberActor(ids.reporter2), createdAt: at(120) }));
    expect(dup.reply?.content).toBe(ACKNOWLEDGED);
    const { status, details, applied } = await execute(w.store, dup.effects);
    expect(details.get('report-2:report')).toEqual({ result: 'folded', into: 'report-1' });
    expect(status.get('report-2:queue')).toBe('skipped');
    expect(applied).toEqual([]);
    expect(w.store.reports()).toMatchObject([{ reportId: 'report-1', duplicateCount: 1 }, { reportId: 'report-2', duplicateOf: 'report-1' }]);
  });

  it('does not collapse after the duplicate window', async () => {
    const w = await filed();
    const late = await w.command(report('report-2', { actor: memberActor(ids.reporter2), createdAt: at(3_601) }));
    expect(late.effects.map((e) => e.kind)).toEqual(['submitReport', 'postReportQueueItem']);
    expect((await execute(w.store, late.effects)).details.get('report-2:report')).toEqual({ result: 'created' });
  });

  it('a retried /report answers the same and creates nothing new', async () => {
    const w = world();
    const first = await w.command(report('report-1'));
    await execute(w.store, first.effects);
    const retry = await w.command(report('report-1', { createdAt: at(5) }));
    expect(retry.reply?.content).toBe(ACKNOWLEDGED);
    expect((await execute(w.store, retry.effects)).applied).toEqual([]);
    expect(w.store.reports()).toHaveLength(1);
  });
});

const button = (id: string, reportId = 'report-1') => componentCustomId(id, reportId);

describe('staff actions', () => {
  it('are refused for members without a moderator role', async () => {
    const w = await filed();
    for (const id of [COMPONENT_IDS.claim, COMPONENT_IDS.resolveModal, COMPONENT_IDS.dismissModal, COMPONENT_IDS.escalateModal]) {
      const result = await w.component(component('i', button(id), { [REASON_FIELD]: 'x' }, memberActor()));
      expect(result).toEqual({ effects: [], reply: { content: NOT_STAFF, ephemeral: true } });
    }
    const mute = await w.command(reportCommand('m', { user: ids.reporter, reason: 'x' }, { commandName: 'report-intake', subcommand: 'mute', actor: memberActor() }));
    expect(mute.effects).toEqual([]);
  });

  it('claim moves an open report to claimed and updates the queue item only if that applied', async () => {
    const w = await filed();
    const result = await w.component(component('c1', button(COMPONENT_IDS.claim)));
    expect(result.effects.map((e) => e.kind)).toEqual(['transitionReport', 'updateReportQueueItem']);
    expect(result.effects[1]).toMatchObject({ dependsOn: 'c1:transition' });
    await execute(w.store, result.effects);
    expect(w.store.reports()[0]).toMatchObject({ status: 'claimed', claimedBy: ids.moderator });
    expect((await w.component(component('c2', button(COMPONENT_IDS.claim)))).effects).toEqual([]);
  });

  it('resolve and dismiss require a reason and store it', async () => {
    for (const [id, status] of [
      [COMPONENT_IDS.resolveModal, 'resolved'],
      [COMPONENT_IDS.dismissModal, 'dismissed'],
    ] as const) {
      const w = await filed();
      for (const fields of [{}, { [REASON_FIELD]: '  ' }] as Record<string, string>[]) {
        expect(await w.component(component('x', button(id), fields))).toEqual({ effects: [], reply: { content: REASON_REQUIRED, ephemeral: true } });
      }
      const result = await w.component(component('x', button(id), { [REASON_FIELD]: 'Handled in DMs' }));
      await execute(w.store, result.effects);
      expect(w.store.reports()[0]).toMatchObject({ status, resolutionReason: 'Handled in DMs' });
      expect(result.effects[1]).toMatchObject({ buttons: [] });
    }
  });

  it('a staff move that lost a race is refused by the store, and the queue item is left alone', async () => {
    const w = await filed();
    const a = await w.component(component('a', button(COMPONENT_IDS.resolveModal), { [REASON_FIELD]: 'done' }));
    const b = await w.component(component('b', button(COMPONENT_IDS.dismissModal), { [REASON_FIELD]: 'nothing to do' }));
    await execute(w.store, a.effects);
    const second = await execute(w.store, b.effects);
    expect(second.details.get('b:transition')).toEqual({ result: 'conflict', status: 'resolved' });
    expect(second.status.get('b:queue')).toBe('skipped');
  });

  it('escalate requires a reason and opens a report-escalation case', async () => {
    const w = await filed();
    expect((await w.component(component('e', button(COMPONENT_IDS.escalateModal)))).effects).toEqual([]);
    const result = await w.component(component('e', button(COMPONENT_IDS.escalateModal), { [REASON_FIELD]: 'Scam link, repeated' }));
    const { applied } = await execute(w.store, result.effects);
    expect(applied.map((e) => e.kind)).toEqual(['escalateReport', 'updateReportQueueItem']);
    expect(w.store.cases()).toMatchObject([
      { caseNumber: 1, type: 'report-escalation', targetUserId: ids.reported, actorId: ids.moderator, reason: 'Scam link, repeated', metadata: { reportId: 'report-1' } },
    ]);
    expect(w.store.reports()[0]).toMatchObject({ status: 'escalated', caseNumber: 1 });
  });

  it('escalate in dry-run opens no case and leaves the report actionable', async () => {
    const w = await filed();
    const cfg = { ...config, safety: { dryRun: true } };
    const result = await w.component(component('e', button(COMPONENT_IDS.escalateModal), { [REASON_FIELD]: 'Scam link' }), cfg);
    const { plan } = await execute(w.store, result.effects, { killSwitch: 'normal', dryRun: true });
    expect(plan.run).toMatchObject([{ kind: 'sendModLog', text: expect.stringMatching(/^\[DRY RUN\] Report escalated/) }]);
    expect(w.store.cases()).toEqual([]);
    expect(w.store.reports()[0]?.status).toBe('open');
  });

  it('report intake can be muted with a case note, after which reports are refused', async () => {
    const w = world();
    const mute = await w.command(
      reportCommand('m1', { user: ids.reporter, reason: 'Repeated false reports' }, { commandName: 'report-intake', subcommand: 'mute', actor: { ...memberActor(ids.moderator), roleIds: [ids.moderatorRole] } }),
    );
    expect(mute.effects.map((e) => e.kind)).toEqual(['muteReportIntake', 'recordCase']);
    await execute(w.store, mute.effects);
    expect(w.store.cases()).toMatchObject([{ type: 'note', targetUserId: ids.reporter, reason: 'Repeated false reports', metadata: { reportIntake: 'muted' } }]);
    expect((await w.command(report('report-1', { createdAt: at(10) }))).reply?.content).toBe(MUTED);

    const noReason = await w.command(reportCommand('m2', { user: ids.reporter, reason: ' ' }, { commandName: 'report-intake', subcommand: 'unmute', actor: { ...memberActor(ids.moderator), roleIds: [ids.moderatorRole] } }));
    expect(noReason.effects).toEqual([]);
  });

  it('a mute in dry-run changes nothing and posts a marked mod-log line', async () => {
    const w = world();
    const mute = await w.command(reportCommand('m1', { user: ids.reporter, reason: 'x' }, { commandName: 'report-intake', subcommand: 'mute', actor: { ...memberActor(ids.moderator), roleIds: [ids.moderatorRole] } }));
    const { plan } = await execute(w.store, mute.effects, { killSwitch: 'normal', dryRun: true });
    expect(plan.run).toHaveLength(1);
    expect(plan.run[0]).toMatchObject({ kind: 'sendModLog', text: expect.stringMatching(/^\[DRY RUN\] Report intake muted/) });
    expect(await w.store.isReportIntakeMuted(ids.guild, ids.reporter)).toBe(false);
    const dryReply = await w.command(
      reportCommand('m2', { user: ids.reporter, reason: 'x' }, { commandName: 'report-intake', subcommand: 'mute', actor: { ...memberActor(ids.moderator), roleIds: [ids.moderatorRole] } }),
      { ...config, safety: { dryRun: true } },
    );
    expect(dryReply.reply?.content).toBe(`Dry run: reports from <@${ids.reporter}> would be refused.`);
  });

  it('a mute posts one mod-log line: its note case', async () => {
    const w = world();
    const mute = await w.command(reportCommand('m1', { user: ids.reporter, reason: 'x' }, { commandName: 'report-intake', subcommand: 'mute', actor: { ...memberActor(ids.moderator), roleIds: [ids.moderatorRole] } }));
    const [intake, note] = mute.effects;
    expect(intake).not.toHaveProperty('modLog');
    expect(note).toMatchObject({ kind: 'recordCase', dependsOn: 'm1:intake', modLog: { channelId: ids.modLog } });
  });
});

describe('dry-run never leaves an actionable second card', () => {
  const DRY: ExecutionMode = { killSwitch: 'normal', dryRun: true };
  const cards = (applied: readonly Effect[]) => applied.filter((e) => e.kind === 'postReportQueueItem' || e.kind === 'updateReportQueueItem');

  it('a new report posts one marked card', async () => {
    const w = world();
    const { applied } = await execute(w.store, (await w.command(report('report-1'))).effects, DRY);
    expect(cards(applied)).toMatchObject([{ kind: 'postReportQueueItem', text: expect.stringMatching(/^\[DRY RUN\]/) }]);
  });

  it('folded: the duplicate posts no card', async () => {
    const w = world();
    await execute(w.store, (await w.command(report('report-1'))).effects, DRY);
    const dup = await w.command(report('report-2', { actor: memberActor(ids.reporter2), createdAt: at(120) }));
    const { details, applied } = await execute(w.store, dup.effects, DRY);
    expect(details.get('report-2:report')).toEqual({ result: 'folded', into: 'report-1' });
    expect(cards(applied)).toEqual([]);
  });

  it('muted (decided by the store): no card', async () => {
    const w = world();
    const filedLate = await w.command(report('report-1'));
    await w.store.setReportIntakeMuted('seed', { guildId: ids.guild, userId: ids.reporter, muted: true, actorId: ids.moderator, reason: 'x' });
    const { details, applied } = await execute(w.store, filedLate.effects, DRY);
    expect(details.get('report-1:report')).toEqual({ result: 'muted' });
    expect(cards(applied)).toEqual([]);
  });

  it('cooldown (decided by the store): no card', async () => {
    const w = world();
    const a = await w.command(report('report-1'));
    const b = await w.command(report('report-2', {}, { user: '100000000000000201' }));
    await execute(w.store, a.effects, DRY);
    const { details, applied } = await execute(w.store, b.effects, DRY);
    expect(details.get('report-2:report')).toEqual({ result: 'cooldown' });
    expect(cards(applied)).toEqual([]);
  });

  it('a staff move that lost a race leaves the card alone', async () => {
    const w = world();
    await execute(w.store, (await w.command(report('report-1'))).effects, DRY);
    const a = await w.component(component('a', button(COMPONENT_IDS.resolveModal), { [REASON_FIELD]: 'done' }));
    const b = await w.component(component('b', button(COMPONENT_IDS.dismissModal), { [REASON_FIELD]: 'nothing' }));
    expect(cards((await execute(w.store, a.effects, DRY)).applied)).toHaveLength(1);
    const lost = await execute(w.store, b.effects, DRY);
    expect(lost.details.get('b:transition')).toEqual({ result: 'conflict', status: 'resolved' });
    expect(cards(lost.applied)).toEqual([]);
  });
});

describe('replies', () => {
  it('never claim a mod-log post, and say "would" in dry-run', async () => {
    const w = await filed();
    const live = await w.component(component('e', button(COMPONENT_IDS.escalateModal), { [REASON_FIELD]: 'x' }));
    expect(live.reply?.content).toBe('Escalated to a case.');
    const dry = await w.component(component('e2', button(COMPONENT_IDS.escalateModal), { [REASON_FIELD]: 'x' }), { ...config, safety: { dryRun: true } });
    expect(dry.reply?.content).toBe('Dry run: this report would be escalated to a case.');
  });
});

describe('card length', () => {
  it('stays under 2000 characters with every field at its input maximum, worst-case escaping and the dry-run marker', () => {
    const maxId = '1'.repeat(20);
    const text = queueText({
      reportId: '9'.repeat(20),
      reporterId: maxId,
      reportedUserId: maxId,
      reason: '@'.repeat(MAX_REPORT_REASON),
      messageLink: `https://canary.discordapp.com/channels/${maxId}/${maxId}/${maxId}`.padEnd(200, '9'),
      createdAt: at(0),
      status: 'dismissed',
      claimedBy: maxId,
      resolutionReason: '@'.repeat(MAX_STAFF_REASON),
      duplicateCount: Number.MAX_SAFE_INTEGER,
    });
    const card = `[DRY RUN] ${text}`;
    expect(card.length).toBeLessThan(2000);
    // Escaping happened before the cut: no bare @ followed by text that could ping.
    for (const line of text.split('\n').filter((l) => /^(Reason|Outcome): /.test(l))) {
      expect(line).not.toMatch(/@(?!\u200b|…)/);
    }
    expect(text).toContain('…');
  });

  it('leaves ordinary text untouched', () => {
    const text = queueText({
      reportId: 'r1',
      reporterId: ids.reporter,
      reportedUserId: ids.reported,
      reason: 'Posted a fake giveaway link',
      messageLink: null,
      createdAt: at(0),
      status: 'open',
      claimedBy: null,
      resolutionReason: null,
      duplicateCount: 0,
    });
    expect(text).toContain('Reason: Posted a fake giveaway link\n');
    expect(text).not.toContain('…');
  });
});

describe('privacy', () => {
  it('reports keep a link, never message text', async () => {
    const result = await world().command(report('report-1'));
    expect(JSON.stringify(result.effects)).not.toMatch(/"content"/);
  });
});
