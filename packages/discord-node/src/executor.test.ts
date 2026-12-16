import type { CaseFields, DiscordPort, Effect, ExecutionMode, Store } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import type { Client } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { createDiscordJsPort } from './discord-port.js';
import { createExecutor, type ReportQueueRenderer } from './executor.js';

const G = '100000000000000001';
const MOD_LOG = '100000000000000002';
const QUEUE = '100000000000000003';
const MOD = '300000000000000001';
const TARGET = '300000000000000002';
const CHANNEL = '500000000000000001';

type Call = { readonly method: string; readonly input: Record<string, unknown> };

function fakeDiscord(failing: readonly string[] = []) {
  const calls: Call[] = [];
  let next = 700;
  const method =
    (name: string) =>
    async (input: object): Promise<never> => {
      if (failing.includes(name)) throw new Error(`${name} refused`);
      calls.push({ method: name, input: { ...input } });
      return undefined as never;
    };
  const discord: DiscordPort = {
    deleteMessage: method('deleteMessage'),
    timeoutMember: method('timeoutMember'),
    untimeoutMember: method('untimeoutMember'),
    kickMember: method('kickMember'),
    banMember: method('banMember'),
    unbanMember: method('unbanMember'),
    setSlowmode: method('setSlowmode'),
    async setChannelLock(input) {
      if (failing.includes('setChannelLock')) throw new Error('setChannelLock refused');
      calls.push({ method: 'setChannelLock', input: { ...input } });
      // The channel started read-only for @everyone (SendMessages denied), threads inherited.
      return { SendMessages: 'deny', SendMessagesInThreads: 'inherit', CreatePublicThreads: 'inherit', CreatePrivateThreads: 'allow' };
    },
    sendDirectMessage: method('sendDirectMessage'),
    editMessage: method('editMessage'),
    async sendMessage(input) {
      if (failing.includes('sendMessage')) throw new Error('sendMessage refused');
      calls.push({ method: 'sendMessage', input: { ...input } });
      return { messageId: String(next++) };
    },
  };
  return { discord, calls };
}

const mode = (m: Partial<ExecutionMode> = {}) => async (): Promise<ExecutionMode> => ({ killSwitch: 'normal', dryRun: false, ...m });

/** Cards show the stored report: its ID, duplicate count and status, with a Claim button while it is open. */
const renderer: ReportQueueRenderer = {
  channelId: QUEUE,
  render: (r) => ({
    content: `Report ${r.reportId} (+${r.duplicateCount}) ${r.status}`,
    buttons: r.status === 'open' ? [{ customId: `report.claim:${r.reportId}`, label: 'Claim', style: 'primary' }] : [],
  }),
};

function setup(opts: { failing?: readonly string[]; mode?: Partial<ExecutionMode>; store?: MemoryStore } = {}) {
  const store = opts.store ?? createMemoryStore();
  const { discord, calls } = fakeDiscord(opts.failing);
  const executor = createExecutor({
    discord,
    store,
    mode: mode(opts.mode),
    reportQueue: renderer,
  });
  return { executor, store, calls, methods: () => calls.map((c) => c.method) };
}

const caseFields = (type: CaseFields['type'], extra: Partial<CaseFields> = {}): CaseFields => ({
  guildId: G,
  type,
  targetUserId: TARGET,
  actorId: MOD,
  ruleId: null,
  channelId: null,
  messageLink: null,
  expiresAt: null,
  metadata: {},
  ...extra,
});

const k = (s: string) => `900000000000000001:${s}`;

const ban: Effect = { kind: 'banMember', idempotencyKey: k('ban'), reason: 'raid', guildId: G, userId: TARGET, deleteMessageSeconds: 0 };
const dm: Effect = { kind: 'notifyUser', idempotencyKey: k('dm'), reason: 'raid', guildId: G, userId: TARGET, text: 'You were banned: raid' };
const banCase: Effect = {
  kind: 'recordCase',
  idempotencyKey: k('case'),
  reason: 'raid',
  dependsOn: k('ban'),
  dmKey: k('dm'),
  case: caseFields('ban'),
  modLog: { channelId: MOD_LOG, summary: 'Ban <@300000000000000002>: raid' },
};

describe('executor: every effect kind', () => {
  it('applies member and channel actions through the port with their reasons', async () => {
    const { executor, methods, calls } = setup();
    const effects: Effect[] = [
      { kind: 'untimeoutMember', idempotencyKey: k('untimeout'), reason: 'appeal', guildId: G, userId: TARGET },
      { kind: 'unbanMember', idempotencyKey: k('unban'), reason: 'appeal', guildId: G, userId: TARGET },
      { kind: 'setSlowmode', idempotencyKey: k('slow'), reason: 'raid', guildId: G, channelId: CHANNEL, seconds: 30 },
      { kind: 'setChannelLock', idempotencyKey: k('lock'), reason: 'raid', guildId: G, channelId: CHANNEL, locked: true },
      { kind: 'timeoutMember', idempotencyKey: k('timeout'), reason: 'spam', guildId: G, userId: TARGET, durationMs: 60_000 },
      { kind: 'kickMember', idempotencyKey: k('kick'), reason: 'spam', guildId: G, userId: TARGET },
      { kind: 'deleteMessage', idempotencyKey: k('delete'), reason: 'spam', guildId: G, channelId: CHANNEL, messageId: '600000000000000001' },
    ];
    const result = await executor.execute(effects, 'manual');
    expect(result.outcomes.every((o) => o.status === 'applied')).toBe(true);
    expect(methods()).toEqual(['untimeoutMember', 'unbanMember', 'setSlowmode', 'setChannelLock', 'timeoutMember', 'kickMember', 'deleteMessage']);
    expect(calls[2]?.input).toMatchObject({ channelId: CHANNEL, seconds: 30, reason: 'raid' });
    expect(calls[3]?.input).toMatchObject({ locked: true, reason: 'raid' });
  });

  it('DMs before a ban, records the case with dm sent, then posts the numbered mod-log line', async () => {
    const { executor, store, calls } = setup();
    // The case is listed before the DM: the executor still sends the DM first, so the case knows how it went.
    const result = await executor.execute([ban, banCase, dm], 'manual');
    expect(calls.map((c) => c.method)).toEqual(['banMember', 'sendDirectMessage', 'sendMessage']);
    expect(calls[2]?.input).toMatchObject({ channelId: MOD_LOG, content: 'Case #1 · Ban <@300000000000000002>: raid' });
    expect(store.cases()[0]).toMatchObject({ caseNumber: 1, reason: 'raid', metadata: { dm: 'sent' } });
    expect(result.outcomes.find((o) => o.effect.kind === 'recordCase')).toMatchObject({ status: 'applied', detail: { caseNumber: 1, dm: 'sent' } });
  });

  it('records a failed DM on the case without failing the action', async () => {
    const { executor, store, methods } = setup({ failing: ['sendDirectMessage'] });
    const result = await executor.execute([dm, ban, banCase], 'manual');
    expect(methods()).toEqual(['banMember', 'sendMessage']);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'failed' });
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['notifyUser', 'failed'],
      ['banMember', 'applied'],
      ['recordCase', 'applied'],
    ]);
  });

  it('marks the DM skipped when the batch had none to send', async () => {
    const { executor, store } = setup();
    await executor.execute([ban, banCase], 'manual');
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });
  });

  it('adds a note with the reason as its text', async () => {
    const { executor, store } = setup();
    await executor.execute([ban, banCase], 'manual');
    const note: Effect = { kind: 'addCaseNote', idempotencyKey: k('note'), reason: 'Appealed by email', guildId: G, caseNumber: 1, authorId: MOD };
    const result = await executor.execute([note], 'manual');
    expect(result.outcomes[0]?.status).toBe('applied');
    expect(store.notes()).toEqual([{ guildId: G, caseNumber: 1, authorId: MOD, text: 'Appealed by email' }]);
  });

  it('mutes report intake and posts its mod-log line', async () => {
    const { executor, store, calls } = setup();
    const mute: Effect = {
      kind: 'muteReportIntake',
      idempotencyKey: k('mute'),
      reason: 'report spam',
      guildId: G,
      userId: TARGET,
      muted: true,
      actorId: MOD,
      modLog: { channelId: MOD_LOG, summary: 'Report intake muted for <@300000000000000002>' },
    };
    await executor.execute([mute], 'manual');
    expect(await store.isReportIntakeMuted(G, TARGET)).toBe(true);
    expect(calls[0]?.input).toMatchObject({ content: 'Report intake muted for <@300000000000000002>' });
  });

  it('mutes report intake without a line when a note case posts it', async () => {
    const { executor, store, calls } = setup();
    const mute: Effect = { kind: 'muteReportIntake', idempotencyKey: k('mute2'), reason: 'report spam', guildId: G, userId: TARGET, muted: true, actorId: MOD };
    expect((await executor.execute([mute], 'manual')).outcomes[0]?.status).toBe('applied');
    expect(await store.isReportIntakeMuted(G, TARGET)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('sets the kill switch only from the state it was planned from', async () => {
    const { executor, store } = setup();
    const change = (key: string, from: 'normal' | 'full-stop'): Effect => ({ kind: 'setKillSwitch', idempotencyKey: key, reason: 'raid', guildId: G, from, state: 'full-stop', configured: 'normal', actorId: MOD });
    expect((await executor.execute([change(k('ks1'), 'normal')], 'manual')).outcomes[0]?.status).toBe('applied');
    expect(await store.getKillSwitch(G)).toBe('full-stop');
    // A second change planned from the old state lost the race: refused, with the state in force.
    const late = await executor.execute([change(k('ks2'), 'normal')], 'manual');
    expect(late.outcomes[0]).toMatchObject({ status: 'refused', detail: { result: 'conflict', current: 'full-stop' } });
  });
});

describe('executor: reports', () => {
  const report = (id: string, reporter: string) => ({ reportId: id, guildId: G, reporterId: reporter, reportedUserId: TARGET, messageLink: null });
  const submit = (id: string, reporter: string): Effect => ({
    kind: 'submitReport',
    idempotencyKey: `${id}:submit`,
    reason: 'spamming invites',
    report: report(id, reporter),
    policy: { cooldownSeconds: 300, duplicateWindowSeconds: 3600 },
  });
  const post = (id: string): Effect => ({
    kind: 'postReportQueueItem',
    idempotencyKey: `${id}:queue`,
    reason: 'report',
    dependsOn: `${id}:submit`,
    guildId: G,
    reportId: id,
    channelId: QUEUE,
    text: `Report ${id}`,
    buttons: [{ customId: `report.claim:${id}`, label: 'Claim', style: 'primary' }],
  });

  it('posts a new report to the queue with buttons and stores the message ID', async () => {
    const { executor, store, calls } = setup();
    const result = await executor.execute([submit('r1', '301'), post('r1')], 'manual');
    expect(result.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(calls[0]?.input).toMatchObject({ channelId: QUEUE, buttons: [{ customId: 'report.claim:r1' }] });
    expect((await store.getReport(G, 'r1'))?.queueMessageId).toBe('700');
  });

  it('folds a duplicate: no new queue item, the original one is re-rendered with the count', async () => {
    const { executor, calls } = setup();
    await executor.execute([submit('r1', '301'), post('r1')], 'manual');
    const result = await executor.execute([submit('r2', '302'), post('r2')], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['submitReport', 'refused'],
      ['postReportQueueItem', 'skipped'],
    ]);
    expect(result.outcomes[0]?.detail).toEqual({ result: 'folded', into: 'r1' });
    expect(calls.map((c) => c.method)).toEqual(['sendMessage', 'editMessage']);
    expect(calls[1]?.input).toMatchObject({ channelId: QUEUE, messageId: '700', content: 'Report r1 (+1) open' });
  });

  it('refuses a report inside the cooldown and posts nothing', async () => {
    const { executor, methods } = setup();
    await executor.execute([submit('r1', '301'), post('r1')], 'manual');
    const result = await executor.execute([submit('r3', '301'), post('r3')], 'manual');
    expect(result.outcomes[0]).toMatchObject({ status: 'refused', detail: { result: 'cooldown' } });
    expect(methods()).toEqual(['sendMessage']);
  });

  it('edits the queue item on a staff move, and refuses a move that lost the race', async () => {
    const { executor, store, calls } = setup();
    await executor.execute([submit('r1', '301'), post('r1')], 'manual');
    const claim = (key: string): Effect => ({ kind: 'transitionReport', idempotencyKey: key, reason: 'claim', guildId: G, reportId: 'r1', from: ['open'], to: 'claimed', actorId: MOD });
    const update: Effect = { kind: 'updateReportQueueItem', idempotencyKey: 'c1:queue', reason: 'claim', dependsOn: 'c1', guildId: G, reportId: 'r1', channelId: QUEUE, text: 'Claimed' };
    const first = await executor.execute([claim('c1'), update], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(calls.at(-1)).toEqual({ method: 'editMessage', input: expect.objectContaining({ messageId: '700', content: 'Report r1 (+0) claimed', buttons: [] }) });
    expect((await store.getReport(G, 'r1'))?.claimedBy).toBe(MOD);

    const late = await executor.execute([claim('c2'), { ...update, idempotencyKey: 'c2:queue', dependsOn: 'c2' }], 'manual');
    expect(late.outcomes.map((o) => o.status)).toEqual(['refused', 'skipped']);
    expect(late.outcomes[0]?.detail).toEqual({ result: 'conflict', status: 'claimed' });
  });

  it('escalates to a numbered case and posts it', async () => {
    const { executor, store, calls } = setup();
    await executor.execute([submit('r1', '301'), post('r1')], 'manual');
    const escalate: Effect = {
      kind: 'escalateReport',
      idempotencyKey: 'e1',
      reason: 'repeated invites',
      guildId: G,
      reportId: 'r1',
      from: ['open', 'claimed'],
      case: (({ guildId: _g, ...rest }) => rest)(caseFields('report-escalation')),
      modLog: { channelId: MOD_LOG, summary: 'Report r1 escalated' },
    };
    const result = await executor.execute([escalate], 'manual');
    expect(result.outcomes[0]).toMatchObject({ status: 'applied', detail: { result: 'applied', caseNumber: 1 } });
    expect((await store.getReport(G, 'r1'))?.caseNumber).toBe(1);
    expect(calls.at(-1)?.input).toMatchObject({ content: 'Case #1 · Report r1 escalated' });
  });
});

describe('executor: channel locks', () => {
  const lock = (key: string, locked: boolean): Effect => ({ kind: 'setChannelLock', idempotencyKey: key, reason: 'raid', guildId: G, channelId: CHANNEL, locked });
  const lockCase = (key: string, type: 'lock' | 'unlock'): Effect => ({
    kind: 'recordCase',
    idempotencyKey: `${key}:case`,
    reason: 'raid',
    dependsOn: key,
    case: caseFields(type, { targetUserId: null, channelId: CHANNEL }),
    modLog: { channelId: MOD_LOG, summary: type },
  });

  it('records what a lock replaced on its case, and an unlock restores exactly that', async () => {
    const { executor, store, calls } = setup();
    await executor.execute([lock('l1', true), lockCase('l1', 'lock')], 'manual');
    expect(store.cases()[0]?.metadata).toEqual({
      'lockReplaced.SendMessages': 'deny',
      'lockReplaced.SendMessagesInThreads': 'inherit',
      'lockReplaced.CreatePublicThreads': 'inherit',
      'lockReplaced.CreatePrivateThreads': 'allow',
    });
    const unlock = await executor.execute([lock('u1', false), lockCase('u1', 'unlock')], 'manual');
    expect(unlock.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(calls.filter((c) => c.method === 'setChannelLock').at(-1)?.input).toMatchObject({
      locked: false,
      restore: { SendMessages: 'deny', SendMessagesInThreads: 'inherit', CreatePublicThreads: 'inherit', CreatePrivateThreads: 'allow' },
    });
  });

  it('refuses an unlock with no toolkit lock to undo, and after one was already undone', async () => {
    const { executor, methods } = setup();
    const none = await executor.execute([lock('u0', false), lockCase('u0', 'unlock')], 'manual');
    expect(none.outcomes.map((o) => [o.status, o.why])).toEqual([
      ['refused', undefined],
      ['skipped', 'dependency-skipped'],
    ]);
    expect(none.outcomes[0]?.detail).toEqual({ result: 'not-locked' });
    expect(methods()).toEqual([]);

    await executor.execute([lock('l1', true), lockCase('l1', 'lock')], 'manual');
    await executor.execute([lock('u1', false), lockCase('u1', 'unlock')], 'manual');
    const again = await executor.execute([lock('u2', false), lockCase('u2', 'unlock')], 'manual');
    expect(again.outcomes[0]?.detail).toEqual({ result: 'not-locked' });
  });

  it('keeps the original state when a locked channel is locked again', async () => {
    const { executor, store } = setup();
    await executor.execute([lock('l1', true), lockCase('l1', 'lock')], 'manual');
    await executor.execute([lock('l2', true), lockCase('l2', 'lock')], 'manual');
    expect(store.cases()[1]?.metadata['lockReplaced.SendMessages']).toBe('deny');
  });
});

describe('executor: queue cards from committed state', () => {
  const submitAndPost = (id: string): Effect[] => [
    { kind: 'submitReport', idempotencyKey: `${id}:submit`, reason: 'spam', report: { reportId: id, guildId: G, reporterId: '301', reportedUserId: TARGET, messageLink: null }, policy: { cooldownSeconds: 0, duplicateWindowSeconds: 0 } },
    { kind: 'postReportQueueItem', idempotencyKey: `${id}:queue`, reason: 'report', dependsOn: `${id}:submit`, guildId: G, reportId: id, channelId: QUEUE, text: 'planned text' },
  ];
  const move = (key: string, from: ('open' | 'claimed')[], to: 'claimed' | 'resolved'): Effect[] => [
    { kind: 'transitionReport', idempotencyKey: key, reason: 'handled', guildId: G, reportId: 'r1', from, to, actorId: MOD },
    { kind: 'updateReportQueueItem', idempotencyKey: `${key}:card`, reason: 'handled', dependsOn: key, guildId: G, reportId: 'r1', channelId: QUEUE, text: `planned ${to}`, buttons: [{ customId: 'report.resolve:r1', label: 'Resolve', style: 'success' }] },
  ];

  it('renders posts and edits from the stored report, not the planned text', async () => {
    const { executor, calls } = setup();
    await executor.execute(submitAndPost('r1'), 'manual');
    await executor.execute(move('c1', ['open'], 'claimed'), 'manual');
    expect(calls.map((c) => c.input['content'])).toEqual(['Report r1 (+0) open', 'Report r1 (+0) claimed']);
    expect(calls[1]?.input).toMatchObject({ messageId: '700', buttons: [] });
  });

  it('cannot let a late claim edit overwrite a resolved card', async () => {
    const store = createMemoryStore();
    const { discord, calls } = fakeDiscord();
    // Edits show the status they read from the store; the first edit is held until the resolve has committed.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const slowDiscord: DiscordPort = {
      ...discord,
      async editMessage(input) {
        if (first) {
          first = false;
          await held;
        }
        return discord.editMessage(input);
      },
    };
    const executor = createExecutor({
      discord: slowDiscord,
      store,
      mode: mode(),
      reportQueue: { channelId: QUEUE, render: (r) => ({ content: `status ${r.status}` }) },
    });
    await executor.execute(submitAndPost('r1'), 'manual');
    const claim = executor.execute(move('c1', ['open'], 'claimed'), 'manual');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const resolve = executor.execute(move('c2', ['open', 'claimed'], 'resolved'), 'manual');
    await new Promise((r) => setTimeout(r, 0));
    release();
    await Promise.all([claim, resolve]);
    const edits = calls.filter((c) => c.method === 'editMessage').map((c) => c.input['content']);
    expect(edits.at(-1)).toBe('status resolved');
    expect((await store.getReport(G, 'r1'))?.status).toBe('resolved');
  });

  it('keeps the dry-run marker on rendered cards', async () => {
    const { executor, calls } = setup({ mode: { dryRun: true } });
    await executor.execute(submitAndPost('r1'), 'manual');
    expect(calls[0]?.input['content']).toBe('[DRY RUN] Report r1 (+0) open');
  });
});

describe('executor: kill switch set while a batch runs', () => {
  it('skips actions not yet started once full-stop is in force, and records no case for them', async () => {
    const store = createMemoryStore();
    const { discord, calls } = fakeDiscord();
    let killSwitch: ExecutionMode['killSwitch'] = 'normal';
    // Another moderator enters full-stop while this batch is sending its DM.
    const slowDm: DiscordPort = {
      ...discord,
      async sendDirectMessage(input) {
        await discord.sendDirectMessage(input);
        killSwitch = 'full-stop';
      },
    };
    const executor = createExecutor({ reportQueue: renderer, discord: slowDm, store, mode: async () => ({ killSwitch, dryRun: false }) });
    const result = await executor.execute([dm, ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status, o.why])).toEqual([
      ['notifyUser', 'applied', undefined],
      ['banMember', 'skipped', 'full-stop'],
      ['recordCase', 'skipped', 'dependency-skipped'],
    ]);
    expect(calls.map((c) => c.method)).toEqual(['sendDirectMessage']);
    expect(store.cases()).toEqual([]);
  });
});

describe('executor: warn (case first, then the DM)', () => {
  const warnCase: Effect = {
    kind: 'recordCase',
    idempotencyKey: k('warn-case'),
    reason: 'spam',
    dmKey: k('warn-dm'),
    case: caseFields('warn'),
    modLog: { channelId: MOD_LOG, summary: 'Warn' },
  };
  const warnDm: Effect = { kind: 'notifyUser', idempotencyKey: k('warn-dm'), reason: 'spam', dependsOn: k('warn-case'), guildId: G, userId: TARGET, text: 'Warning (case #?)' };

  it('records the case, sends the DM after it, then stores dm sent on the case', async () => {
    const { executor, store, methods } = setup();
    const result = await executor.execute([warnCase, warnDm], 'manual');
    expect(methods()).toEqual(['sendMessage', 'sendDirectMessage']);
    expect(result.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'sent' });
  });

  it('stores dm failed when the DM fails, and the warn still stands', async () => {
    const { executor, store } = setup({ failing: ['sendDirectMessage'] });
    await executor.execute([warnCase, warnDm], 'manual');
    expect(store.cases()[0]).toMatchObject({ caseNumber: 1, metadata: { dm: 'failed' } });
  });

  it('leaves dm skipped when the DM did not run', async () => {
    const { executor, store } = setup();
    await executor.execute([warnCase], 'manual');
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });
  });
});

describe('executor: dry-run, failures and replay', () => {
  it('records the case on replay when the ban succeeded but the case insert failed', async () => {
    const store = createMemoryStore();
    let failInsert = true;
    const flaky: Store = Object.assign(Object.create(null) as object, store, {
      async createCase(key: string, input: Parameters<Store['createCase']>[1]) {
        if (failInsert) {
          failInsert = false;
          throw new Error('connection reset');
        }
        return store.createCase(key, input);
      },
    }) as Store;
    const { discord, calls } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flaky, mode: mode() });
    const first = await executor.execute([ban, banCase], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'failed']);
    expect(store.cases()).toEqual([]);
    const replay = await executor.execute([ban, banCase], 'manual');
    expect(replay.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['banMember', 'duplicate'],
      ['recordCase', 'applied'],
    ]);
    expect(calls.filter((c) => c.method === 'banMember')).toHaveLength(1);
    expect(store.cases()).toHaveLength(1);
  });

  it('writes a case lost after its ban succeeded when the batch is replayed, without banning again', async () => {
    const store = createMemoryStore();
    const first = setup({ store, failing: ['sendMessage'] });
    // Simulate a crash after the ban: the ban's key is applied, the case never ran.
    await first.executor.execute([ban], 'manual');
    const replay = setup({ store });
    const result = await replay.executor.execute([ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['banMember', 'duplicate'],
      ['recordCase', 'applied'],
    ]);
    expect(replay.methods()).toEqual(['sendMessage']);
    expect(store.cases()).toHaveLength(1);
  });

  it('applies nothing external in dry-run: no ban, no DM, no case, only a marked mod-log line', async () => {
    const { executor, store, calls } = setup({ mode: { dryRun: true } });
    await executor.execute([dm, ban, banCase], 'manual');
    expect(calls).toEqual([{ method: 'sendMessage', input: { channelId: MOD_LOG, content: '[DRY RUN] Ban <@300000000000000002>: raid' } }]);
    expect(store.cases()).toEqual([]);
  });

  it('records no case when the ban fails, and the DM still went out', async () => {
    const { executor, store, methods } = setup({ failing: ['banMember'] });
    const result = await executor.execute([dm, ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['notifyUser', 'applied'],
      ['banMember', 'failed'],
      ['recordCase', 'skipped'],
    ]);
    expect(methods()).toEqual(['sendDirectMessage']);
    expect(store.cases()).toEqual([]);
  });

  it('keeps the case when only its mod-log post fails, and reports the error', async () => {
    const { executor, store } = setup({ failing: ['sendMessage'] });
    const result = await executor.execute([ban, banCase], 'manual');
    expect(store.cases()).toHaveLength(1);
    expect(result.outcomes[1]).toMatchObject({ status: 'applied', detail: { caseNumber: 1 }, error: expect.any(Error) });
  });

  it('replays a whole batch without applying, DMing, numbering or posting anything twice', async () => {
    const { executor, store, methods } = setup();
    await executor.execute([dm, ban, banCase], 'manual');
    const replay = await executor.execute([dm, ban, banCase], 'manual');
    expect(replay.outcomes.map((o) => o.status)).toEqual(['duplicate', 'duplicate', 'duplicate']);
    expect(methods()).toEqual(['sendDirectMessage', 'banMember', 'sendMessage']);
    expect(store.cases()).toHaveLength(1);
  });
});

describe('createDiscordJsPort', () => {
  it('disables mentions on every post, edit and DM', async () => {
    const sent: unknown[] = [];
    const channel = {
      isSendable: () => true,
      send: async (options: unknown) => {
        sent.push(options);
        return { id: '1' };
      },
      messages: { edit: async (_id: string, options: unknown) => void sent.push(options) },
    };
    const client = {
      channels: { fetch: async () => channel },
      users: { send: async (_id: string, options: unknown) => void sent.push(options) },
      guilds: { fetch: async () => ({ name: 'Crescent Test' }) },
    } as unknown as Client;
    const port = createDiscordJsPort(client);
    await port.sendMessage({ channelId: QUEUE, content: '@everyone', buttons: [{ customId: 'report.claim:1', label: 'Claim', style: 'primary' }] });
    await port.editMessage({ channelId: QUEUE, messageId: '1', content: 'x' });
    await port.sendDirectMessage({ guildId: G, userId: TARGET, content: 'hi' });
    expect(sent).toHaveLength(3);
    for (const options of sent) expect(options).toMatchObject({ allowedMentions: { parse: [], repliedUser: false } });
    expect(sent[0]).toMatchObject({ components: [{ type: 1, components: [{ type: 2, custom_id: 'report.claim:1', style: 1 }] }] });
    expect(sent[1]).toMatchObject({ components: [] });
  });

  describe('sendDirectMessage server-name line', () => {
    const DM = 'You have been banned from the server by the moderators.\nReason: Repeated spam after warnings';

    /** A port whose bot is `botName` in a guild named `guildName` (undefined: the guild fetch fails). */
    const dmVia = async (botName: { globalName: string | null; username: string }, guildName: string | undefined) => {
      const sent: { content: string }[] = [];
      const client = {
        user: botName,
        users: { send: async (_id: string, options: { content: string }) => void sent.push(options) },
        guilds: { fetch: async () => (guildName === undefined ? Promise.reject(new Error('unknown guild')) : { name: guildName }) },
      } as unknown as Client;
      await createDiscordJsPort(client).sendDirectMessage({ guildId: G, userId: TARGET, content: DM });
      expect(sent).toHaveLength(1);
      return sent[0]!.content;
    };

    it('leaves the line out when the bot name matches the server name', async () => {
      expect(await dmVia({ globalName: 'Crescent Calling', username: 'crescentbot' }, 'Crescent Calling')).toBe(DM);
    });

    it('leaves the line out when the names differ only in case and surrounding space', async () => {
      expect(await dmVia({ globalName: null, username: 'crescent calling' }, ' Crescent Calling ')).toBe(DM);
    });

    it('adds the line when the bot name differs from the server name', async () => {
      expect(await dmVia({ globalName: 'Modbot', username: 'modbot' }, 'Crescent Calling')).toBe(`**Crescent Calling**\n${DM}`);
    });

    it('sends the text alone when the guild cannot be fetched', async () => {
      expect(await dmVia({ globalName: 'Modbot', username: 'modbot' }, undefined)).toBe(DM);
    });
  });
});

// -------------------------------------------------------------------------------------------------------------
// Fix round 2

/** A Store whose methods can be wrapped per test. */
function wrapStore(store: MemoryStore, overrides: Partial<Store>): Store {
  return Object.assign(Object.create(null) as object, store, overrides) as Store;
}

describe('executor: live kill switch (round 2)', () => {
  it('does not dispatch a ban when full-stop takes effect during its claim', async () => {
    const store = createMemoryStore();
    let killSwitch: ExecutionMode['killSwitch'] = 'normal';
    const flipping = wrapStore(store, {
      async claimEffect(key, kind) {
        const result = await store.claimEffect(key, kind);
        if (kind === 'banMember') killSwitch = 'full-stop'; // another moderator, while the claim was in flight
        return result;
      },
    });
    const { discord, calls } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flipping, mode: async () => ({ killSwitch, dryRun: false }) });
    const result = await executor.execute([ban, banCase], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status, o.why])).toEqual([
      ['banMember', 'skipped', 'full-stop'],
      ['recordCase', 'skipped', 'dependency-skipped'],
    ]);
    expect(calls).toEqual([]);
    expect(store.cases()).toEqual([]);
  });

  it('still records the case and its mod-log line for a ban already taken, but starts nothing new', async () => {
    const store = createMemoryStore();
    const { discord, calls } = fakeDiscord();
    let killSwitch: ExecutionMode['killSwitch'] = 'normal';
    const banThenStop: DiscordPort = {
      ...discord,
      async banMember(input) {
        await discord.banMember(input);
        killSwitch = 'full-stop';
      },
    };
    const note: Effect = { kind: 'sendModLog', idempotencyKey: k('extra'), reason: 'raid', guildId: G, channelId: MOD_LOG, text: 'extra post' };
    const executor = createExecutor({ reportQueue: renderer, discord: banThenStop, store, mode: async () => ({ killSwitch, dryRun: false }) });
    const result = await executor.execute([ban, banCase, note], 'manual');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status, o.why])).toEqual([
      ['banMember', 'applied', undefined],
      ['recordCase', 'applied', undefined],
      ['sendModLog', 'skipped', 'full-stop'],
    ]);
    expect(calls.map((c) => c.method)).toEqual(['banMember', 'sendMessage']);
    expect(store.cases()).toHaveLength(1);
  });
});

describe('executor: channel locks (round 2)', () => {
  /** A channel whose @everyone overwrite really changes, with a slow lock call. */
  function statefulChannel() {
    let state: Record<string, 'allow' | 'deny' | 'inherit'> = { SendMessages: 'deny', SendMessagesInThreads: 'inherit', CreatePublicThreads: 'inherit', CreatePrivateThreads: 'allow' };
    const { discord } = fakeDiscord();
    const port: DiscordPort = {
      ...discord,
      async setChannelLock(input) {
        const before = { ...state } as never;
        await new Promise((resolve) => setTimeout(resolve, 5));
        state = input.locked
          ? { SendMessages: 'deny', SendMessagesInThreads: 'deny', CreatePublicThreads: 'deny', CreatePrivateThreads: 'deny' }
          : { ...input.restore };
        return before;
      },
    };
    return { port, state: () => state };
  }
  const lock = (key: string, locked: boolean): Effect => ({ kind: 'setChannelLock', idempotencyKey: key, reason: 'raid', guildId: G, channelId: CHANNEL, locked });
  const lockCase = (key: string, type: 'lock' | 'unlock'): Effect => ({
    kind: 'recordCase',
    idempotencyKey: `${key}:case`,
    reason: 'raid',
    dependsOn: key,
    case: caseFields(type, { targetUserId: null, channelId: CHANNEL }),
    modLog: { channelId: MOD_LOG, summary: type },
  });

  it('serializes concurrent locks, so the second keeps the original state and one unlock restores it', async () => {
    const store = createMemoryStore();
    const channel = statefulChannel();
    const executor = createExecutor({ reportQueue: renderer, discord: channel.port, store, mode: mode() });
    await Promise.all([executor.execute([lock('l1', true), lockCase('l1', 'lock')], 'manual'), executor.execute([lock('l2', true), lockCase('l2', 'lock')], 'manual')]);
    expect(store.cases().map((c) => c.metadata['lockReplaced.CreatePrivateThreads'])).toEqual(['allow', 'allow']);
    await executor.execute([lock('u1', false), lockCase('u1', 'unlock')], 'manual');
    expect(channel.state()).toEqual({ SendMessages: 'deny', SendMessagesInThreads: 'inherit', CreatePublicThreads: 'inherit', CreatePrivateThreads: 'allow' });
  });

  it('can still unlock in the same process when the lock case failed to save', async () => {
    const store = createMemoryStore();
    let failCase = true;
    const flaky = wrapStore(store, {
      async createCase(key, input) {
        if (failCase) {
          failCase = false;
          throw new Error('connection reset');
        }
        return store.createCase(key, input);
      },
    });
    const channel = statefulChannel();
    const executor = createExecutor({ reportQueue: renderer, discord: channel.port, store: flaky, mode: mode() });
    await executor.execute([lock('l1', true), lockCase('l1', 'lock')], 'manual');
    expect(store.cases()).toEqual([]);
    const unlock = await executor.execute([lock('u1', false), lockCase('u1', 'unlock')], 'manual');
    expect(unlock.outcomes[0]?.status).toBe('applied');
    expect(channel.state()['CreatePrivateThreads']).toBe('allow');
  });
});

describe('executor: warn DM recorded on its case (round 2)', () => {
  const warnCase: Effect = {
    kind: 'recordCase',
    idempotencyKey: k('warn-case'),
    reason: 'spam',
    dmKey: k('warn-dm'),
    case: caseFields('warn'),
    modLog: { channelId: MOD_LOG, summary: 'Warn' },
  };
  const warnDm: Effect = { kind: 'notifyUser', idempotencyKey: k('warn-dm'), reason: 'spam', dependsOn: k('warn-case'), guildId: G, userId: TARGET, text: 'Warning' };

  it('case saved, full-stop stops the DM, resume, replay: the DM is sent and the case says sent', async () => {
    const store = createMemoryStore();
    let killSwitch: ExecutionMode['killSwitch'] = 'normal';
    const { discord, calls } = fakeDiscord();
    const stopAfterPost: DiscordPort = {
      ...discord,
      async sendMessage(input) {
        const result = await discord.sendMessage(input);
        killSwitch = 'full-stop'; // set while the warn's mod-log line was being posted
        return result;
      },
    };
    const executor = createExecutor({ reportQueue: renderer, discord: stopAfterPost, store, mode: async () => ({ killSwitch, dryRun: false }) });
    const first = await executor.execute([warnCase, warnDm], 'manual');
    expect(first.outcomes.map((o) => [o.status, o.why])).toEqual([
      ['applied', undefined],
      ['skipped', 'full-stop'],
    ]);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });

    killSwitch = 'normal';
    const replay = await executor.execute([warnCase, warnDm], 'manual');
    expect(replay.outcomes.map((o) => o.status)).toEqual(['duplicate', 'applied']);
    expect(calls.filter((c) => c.method === 'sendDirectMessage')).toHaveLength(1);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'sent' });
  });

  it('retries a failed dm write on replay without sending the DM again', async () => {
    const store = createMemoryStore();
    let failDmWrite = true;
    const flaky = wrapStore(store, {
      async setCaseDm(guildId, caseNumber, dm) {
        if (failDmWrite) {
          failDmWrite = false;
          throw new Error('connection reset');
        }
        return store.setCaseDm(guildId, caseNumber, dm);
      },
    });
    const { discord, calls } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flaky, mode: mode() });
    const first = await executor.execute([warnCase, warnDm], 'manual');
    expect(first.outcomes[1]).toMatchObject({ status: 'applied', error: expect.any(Error) });
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });
    await executor.execute([warnCase, warnDm], 'manual');
    expect(calls.filter((c) => c.method === 'sendDirectMessage')).toHaveLength(1);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'sent' });
  });
});

describe('executor: DM stopped after its claim (round 3)', () => {
  const warnCase: Effect = {
    kind: 'recordCase',
    idempotencyKey: k('warn-case'),
    reason: 'spam',
    dmKey: k('warn-dm'),
    case: caseFields('warn'),
    modLog: { channelId: MOD_LOG, summary: 'Warn' },
  };
  const warnDm: Effect = { kind: 'notifyUser', idempotencyKey: k('warn-dm'), reason: 'spam', dependsOn: k('warn-case'), guildId: G, userId: TARGET, text: 'Warning' };

  it('records dm skipped, keeps it on replay, and never sends the DM after a resume', async () => {
    const store = createMemoryStore();
    let killSwitch: ExecutionMode['killSwitch'] = 'normal';
    const flipping = wrapStore(store, {
      async claimEffect(key, kind) {
        const result = await store.claimEffect(key, kind);
        if (kind === 'notifyUser') killSwitch = 'full-stop'; // set while the DM's claim was in flight
        return result;
      },
    });
    const { discord, calls } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flipping, mode: async () => ({ killSwitch, dryRun: false }) });
    const first = await executor.execute([warnCase, warnDm], 'manual');
    expect(first.outcomes.map((o) => [o.effect.kind, o.status, o.why])).toEqual([
      ['recordCase', 'applied', undefined],
      ['notifyUser', 'skipped', 'full-stop'],
    ]);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });

    killSwitch = 'normal';
    const replay = await executor.execute([warnCase, warnDm], 'manual');
    expect(replay.outcomes.map((o) => [o.effect.kind, o.status, o.alreadyApplied])).toEqual([
      ['recordCase', 'duplicate', true],
      ['notifyUser', 'duplicate', false],
    ]);
    expect(calls.filter((c) => c.method === 'sendDirectMessage')).toEqual([]);
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'skipped' });
  });

  it('still records dm failed when Discord refused the DM', async () => {
    const store = createMemoryStore();
    const { discord } = fakeDiscord();
    const refusing: DiscordPort = {
      ...discord,
      async sendDirectMessage() {
        throw new Error('Cannot send messages to this user');
      },
    };
    const executor = createExecutor({ reportQueue: renderer, discord: refusing, store, mode: mode() });
    await executor.execute([warnCase, warnDm], 'manual');
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'failed' });
    await executor.execute([warnCase, warnDm], 'manual');
    expect(store.cases()[0]?.metadata).toEqual({ dm: 'failed' });
  });
});

describe('executor: replays return the original record result (round 2)', () => {
  const submit: Effect = {
    kind: 'submitReport',
    idempotencyKey: 'r1:submit',
    reason: 'spam',
    report: { reportId: 'r1', guildId: G, reporterId: '301', reportedUserId: TARGET, messageLink: null },
    policy: { cooldownSeconds: 300, duplicateWindowSeconds: 3600 },
  };
  const post: Effect = { kind: 'postReportQueueItem', idempotencyKey: 'r1:queue', reason: 'report', dependsOn: 'r1:submit', guildId: G, reportId: 'r1', channelId: QUEUE, text: 'planned' };

  it('posts the card on replay when intake committed but the card claim failed', async () => {
    const store = createMemoryStore();
    let failClaim = true;
    const flaky = wrapStore(store, {
      async claimEffect(key, kind) {
        if (failClaim && kind === 'postReportQueueItem') {
          failClaim = false;
          throw new Error('connection reset');
        }
        return store.claimEffect(key, kind);
      },
    });
    const { discord, calls } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flaky, mode: mode() });
    const first = await executor.execute([submit, post], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'failed']);
    const replay = await executor.execute([submit, post], 'manual');
    expect(replay.outcomes.map((o) => [o.status, o.alreadyApplied])).toEqual([
      ['duplicate', true],
      ['applied', undefined],
    ]);
    expect(calls.map((c) => c.method)).toEqual(['sendMessage']);
    expect((await store.getReport(G, 'r1'))?.queueMessageId).toBe('700');
  });

  it('keeps a refused intake refused on replay, with its reason', async () => {
    const store = createMemoryStore();
    const { executor } = setup({ store });
    await store.setReportIntakeMuted('m', { guildId: G, userId: '301', muted: true, actorId: MOD, reason: 'abuse' });
    await executor.execute([submit, post], 'manual');
    const replay = await executor.execute([submit, post], 'manual');
    expect(replay.outcomes.map((o) => o.status)).toEqual(['duplicate', 'skipped']);
    expect(replay.outcomes[0]).toMatchObject({ alreadyApplied: false, detail: { result: 'muted' } });
  });

  it('writes the case of a kill-switch resume on replay when its first insert failed', async () => {
    const store = createMemoryStore();
    let failCase = true;
    const flaky = wrapStore(store, {
      async createCase(key, input) {
        if (failCase) {
          failCase = false;
          throw new Error('connection reset');
        }
        return store.createCase(key, input);
      },
    });
    const resume: Effect = { kind: 'setKillSwitch', idempotencyKey: 'ks', reason: 'over', guildId: G, from: 'full-stop', state: 'normal', configured: 'full-stop', actorId: MOD };
    const resumeCase: Effect = {
      kind: 'recordCase',
      idempotencyKey: 'ks:case',
      reason: 'over',
      dependsOn: 'ks',
      case: caseFields('killswitch', { targetUserId: null }),
      modLog: { channelId: MOD_LOG, summary: 'Kill switch: normal' },
    };
    const { discord } = fakeDiscord();
    const executor = createExecutor({ reportQueue: renderer, discord, store: flaky, mode: mode({ killSwitch: 'full-stop' }) });
    const first = await executor.execute([resume, resumeCase], 'manual');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'failed']);
    const replay = await createExecutor({ reportQueue: renderer, discord, store: flaky, mode: mode() }).execute([resume, resumeCase], 'manual');
    expect(replay.outcomes.map((o) => o.status)).toEqual(['duplicate', 'applied']);
    expect(store.cases()).toHaveLength(1);
  });

  it('posts nothing for a missing report and fails with a safe error name', async () => {
    const { executor, calls } = setup();
    const update: Effect = { kind: 'updateReportQueueItem', idempotencyKey: 'x:card', reason: 'r', guildId: G, reportId: 'missing', channelId: QUEUE, text: 'planned text' };
    const result = await executor.execute([update], 'manual');
    expect(result.outcomes[0]).toMatchObject({ status: 'failed', error: { name: 'ReportNotFound' } });
    expect(calls).toEqual([]);
  });
});

describe('boost recognition effects', () => {
  const RECOGNITION = '500000000000000005';
  const startedAt = new Date('2026-12-01T12:00:00.000Z');
  const key = `recognition:boost:${G}:${TARGET}:${startedAt.getTime()}`;
  const start: Effect = { kind: 'startBoostPeriod', idempotencyKey: `${key}:start`, reason: 'Server boost started', guildId: G, userId: TARGET, startedAt };
  const thanks: Effect = {
    kind: 'sendChannelMessage',
    idempotencyKey: `${key}:thanks`,
    reason: 'Thank a new server booster',
    dependsOn: `${key}:start`,
    guildId: G,
    channelId: RECOGNITION,
    text: `Thanks for boosting the server, <@${TARGET}>.`,
    dryRunLog: { channelId: MOD_LOG, summary: `Booster thank-you, not posted in <#${RECOGNITION}>: Thanks for boosting the server, <@${TARGET}>.` },
  };

  it('records the boost, then posts the thank-you once, even when the batch is replayed', async () => {
    const { executor, store, calls } = setup();
    const first = await executor.execute([start, thanks], 'automated');
    expect(first.outcomes.map((o) => o.status)).toEqual(['applied', 'applied']);
    // A replayed start authorizes nothing: only the run that opened the period may post.
    const replay = await executor.execute([start, thanks], 'automated');
    expect(replay.outcomes.map((o) => [o.status, o.why])).toEqual([
      ['duplicate', undefined],
      ['skipped', 'dependency-skipped'],
    ]);
    expect(calls).toEqual([{ method: 'sendMessage', input: { channelId: RECOGNITION, content: `Thanks for boosting the server, <@${TARGET}>.` } }]);
    expect(store.boostPeriods()).toEqual([{ guildId: G, userId: TARGET, startedAt, endedAt: null }]);
  });

  it('posts nothing when a period was already open (the store refuses the start)', async () => {
    const { executor, store, calls } = setup();
    await store.startBoostPeriod('earlier', { guildId: G, userId: TARGET, startedAt: new Date(0) });
    const result = await executor.execute([start, thanks], 'automated');
    expect(result.outcomes.map((o) => [o.status, o.why])).toEqual([
      ['refused', undefined],
      ['skipped', 'dependency-skipped'],
    ]);
    expect(calls).toEqual([]);
  });

  it('closes only the open period it names', async () => {
    const { executor, store } = setup();
    await executor.execute([start], 'automated');
    const end = (from: Date): Effect => ({
      kind: 'endBoostPeriod',
      idempotencyKey: `end:${from.getTime()}`,
      reason: 'Server boost ended',
      guildId: G,
      userId: TARGET,
      startedAt: from,
      endedAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect((await executor.execute([end(new Date(0))], 'automated')).outcomes[0]).toMatchObject({ status: 'refused', detail: { result: 'unchanged' } });
    expect((await executor.execute([end(startedAt)], 'automated')).outcomes[0]?.status).toBe('applied');
    expect(store.boostPeriods()[0]?.endedAt).toEqual(new Date('2026-12-02T00:00:00.000Z'));
  });

  it('reopens a closed period only from the end it names, with no other period open, and never twice for one key', async () => {
    const { executor, store, calls } = setup();
    await executor.execute([start], 'automated');
    const endedAt = new Date('2026-12-02T00:00:00.000Z');
    await store.endBoostPeriod('stale-end', { guildId: G, userId: TARGET, startedAt, endedAt });
    const reopen = (end: Date): Effect => ({
      kind: 'reopenBoostPeriod',
      idempotencyKey: `${key}:reopen:${end.getTime()}`,
      reason: 'Server boost still running',
      guildId: G,
      userId: TARGET,
      startedAt,
      endedAt: end,
    });
    expect((await executor.execute([reopen(new Date(0))], 'automated')).outcomes[0]).toMatchObject({ status: 'refused', detail: { result: 'unchanged' } });
    expect((await executor.execute([reopen(endedAt)], 'automated')).outcomes[0]?.status).toBe('applied');
    expect(store.boostPeriods()).toEqual([{ guildId: G, userId: TARGET, startedAt, endedAt: null }]);
    expect((await executor.execute([reopen(endedAt)], 'automated')).outcomes[0]?.status).toBe('duplicate');
    // A period with this start exists, even closed, so it is never started (or thanked) again.
    await store.endBoostPeriod('end-again', { guildId: G, userId: TARGET, startedAt, endedAt });
    expect((await executor.execute([{ ...start, idempotencyKey: 'other-start' }], 'automated')).outcomes[0]?.status).toBe('refused');
    expect(calls).toEqual([]);
  });

  it('in dry-run records the boost and posts the marked line to the mod-log, nothing to the recognition channel', async () => {
    const { executor, store, calls } = setup({ mode: { dryRun: true } });
    await executor.execute([start, thanks], 'automated');
    expect(calls).toEqual([
      { method: 'sendMessage', input: { channelId: MOD_LOG, content: `[DRY RUN] Booster thank-you, not posted in <#${RECOGNITION}>: Thanks for boosting the server, <@${TARGET}>.` } },
    ]);
    expect(store.boostPeriods()).toHaveLength(1);
  });

  it('in dry-run shows no preview when the store refuses the start (a period already open)', async () => {
    const { executor, store, calls } = setup({ mode: { dryRun: true } });
    await store.startBoostPeriod('earlier', { guildId: G, userId: TARGET, startedAt: new Date(0) });
    const result = await executor.execute([start, thanks], 'automated');
    expect(result.outcomes.map((o) => [o.effect.kind, o.status])).toEqual([
      ['startBoostPeriod', 'refused'],
      ['sendModLog', 'skipped'],
    ]);
    expect(calls).toEqual([]);
  });

  it('does not thank, live, a boost first recorded in dry-run and since ended, when its start is replayed', async () => {
    const { store, executor: dryRun } = setup({ mode: { dryRun: true } });
    await dryRun.execute([start, thanks], 'automated');
    const end: Effect = {
      kind: 'endBoostPeriod',
      idempotencyKey: `${key}:end`,
      reason: 'Server boost ended',
      guildId: G,
      userId: TARGET,
      startedAt,
      endedAt: new Date(startedAt.getTime() + 60_000),
    };
    await dryRun.execute([end], 'automated');

    // Dry-run turned off; the start is delivered again within the 15 minutes.
    const { executor: live, calls } = setup({ store });
    const replay = await live.execute([start, thanks], 'automated');
    expect(replay.outcomes.map((o) => [o.effect.kind, o.status, o.why])).toEqual([
      ['startBoostPeriod', 'duplicate', undefined],
      ['sendChannelMessage', 'skipped', 'dependency-skipped'],
    ]);
    expect(calls).toEqual([]);
    expect(store.boostPeriods()).toEqual([{ guildId: G, userId: TARGET, startedAt, endedAt: new Date(startedAt.getTime() + 60_000) }]);
  });

  it('with automation paused or fully stopped, neither records nor posts', async () => {
    for (const killSwitch of ['pause-automation', 'full-stop'] as const) {
      const { executor, store, calls } = setup({ mode: { killSwitch } });
      const result = await executor.execute([start, thanks], 'automated');
      expect(result.outcomes.map((o) => o.status)).toEqual(['skipped', 'skipped']);
      expect(calls).toEqual([]);
      expect(store.boostPeriods()).toEqual([]);
    }
  });
});
