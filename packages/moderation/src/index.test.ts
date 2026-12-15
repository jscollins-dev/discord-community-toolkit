import { planEffects, readPortOf, type Effect, type ExecutionMode, type HandlerResult, type Origin } from '@dctk/core';
import { createMemoryStore, type MemoryStore } from '@dctk/core/testing';
import { describe, expect, it } from 'vitest';
import { command, config, ids, memberActor, memberFacts } from './fixtures.js';
import { CHANNEL_CONTROLS_OFF, handleModerationCommand, moderationCommands, NOT_A_MODERATOR, parseDuration, REASON_REQUIRED, type ModerationConfig } from './index.js';

const run = async (event: Parameters<typeof handleModerationCommand>[0], cfg: ModerationConfig = config, store: MemoryStore = createMemoryStore()) =>
  (await handleModerationCommand(event, { config: cfg, clock: { now: () => event.createdAt }, read: readPortOf(store) })) as HandlerResult;

// ---------------------------------------------------------------------------------------------------------------
// A stand-in for the executor: plans with the core planner, skips an effect whose dependency did not apply, and
// applies records through the memory store's claim-based writes. External effects and posts are only claimed.

type Status = 'applied' | 'refused' | 'duplicate' | 'skipped';
const NORMAL: ExecutionMode = { killSwitch: 'normal', dryRun: false };

async function execute(store: MemoryStore, effects: readonly Effect[], mode: ExecutionMode = NORMAL, origin: Origin = 'manual') {
  const plan = planEffects(effects, { mode, origin });
  const status = new Map<string, Status>();
  const details = new Map<string, unknown>();
  for (const effect of plan.run) {
    if (effect.dependsOn !== undefined && status.get(effect.dependsOn) !== 'applied') {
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
    case 'setKillSwitch':
      return done(await store.setKillSwitch(key, { guildId: e.guildId, state: e.state, actorId: e.actorId }));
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
    default:
      return done(await store.claimEffect(key, e.kind));
  }
}

const reasoned = {
  warn: { user: ids.member },
  timeout: { user: ids.member, duration: '1h' },
  untimeout: { user: ids.member },
  kick: { user: ids.member },
  ban: { user: ids.member },
  unban: { user_id: ids.member },
} as const;

describe('moderator-only guard', () => {
  it('refuses every moderation command from a member without a moderator role, with no effects', async () => {
    for (const spec of moderationCommands) {
      const result = await run(command(spec.name, { user: ids.member, reason: 'x' }, { actor: memberActor, subcommand: spec.subcommands?.[0]?.name }));
      expect(result.effects, spec.name).toEqual([]);
      expect(result.reply).toEqual({ content: NOT_A_MODERATOR, ephemeral: true });
    }
  });

  it('does not let the guild owner through without a moderator role', async () => {
    const owner = { userId: ids.owner, roleIds: [], isGuildOwner: true };
    expect((await run(command('warn', { user: ids.member, reason: 'x' }, { actor: owner }))).reply?.content).toBe(NOT_A_MODERATOR);
  });

  it('registers every moderation command as moderator-only', () => {
    expect(moderationCommands.every((c) => c.access === 'moderator')).toBe(true);
  });
});

describe('hierarchy refusal', () => {
  const targets = {
    Developer: memberFacts({ roleIds: [ids.developerRole], highestRolePosition: 2 }),
    'Master Tester': memberFacts({ roleIds: [ids.masterTesterRole], highestRolePosition: 2 }),
    'the bot': memberFacts({ userId: ids.bot, isBot: true }),
    'the owner': memberFacts({ userId: ids.owner }),
    'a role at the bot’s position': memberFacts({ highestRolePosition: 10 }),
    'a role above the bot': memberFacts({ highestRolePosition: 11 }),
  };
  for (const [name, target] of Object.entries(targets)) {
    it(`refuses warn/timeout/untimeout/kick/ban against ${name}`, async () => {
      for (const [cmd, options] of Object.entries(reasoned)) {
        if (cmd === 'unban') continue;
        const result = await run(command(cmd, { ...options, user: target.userId, reason: 'x' }, { members: { user: target } }));
        expect(result.effects, `${cmd} ${name}`).toEqual([]);
        expect(result.reply?.ephemeral).toBe(true);
        expect(result.reply?.content).toMatch(/can’t/);
      }
    });
  }

  it('acts on an ordinary member below the bot', async () => {
    const result = await run(command('kick', { user: ids.member, reason: 'spam' }));
    expect(result.effects.map((e) => e.kind)).toEqual(['notifyUser', 'kickMember', 'recordCase']);
  });
});

describe('reasons', () => {
  it('are required for every punitive and state-changing command', async () => {
    const cfg = { ...config, modules: { moderation: { dm: true, channelControls: true } } };
    const cases = [
      ...Object.entries(reasoned).map(([name, options]) => command(name, options)),
      command('slowmode', { channel: ids.channel, seconds: 10 }),
      command('lock', { channel: ids.channel }),
      command('unlock', { channel: ids.channel }),
      command('killswitch', {}, { subcommand: 'full-stop' }),
      command('killswitch', {}, { subcommand: 'resume' }),
      command('killswitch', {}, { subcommand: 'pause-automation' }),
    ];
    for (const event of cases) {
      for (const reason of [undefined, '', '   ']) {
        const result = await run({ ...event, options: { ...event.options, ...(reason === undefined ? {} : { reason }) } }, cfg);
        expect(result.effects, `${event.commandName} ${event.subcommand ?? ''}`).toEqual([]);
        expect(result.reply?.content).toBe(REASON_REQUIRED);
      }
    }
  });

  it('put the same trimmed reason on every effect', async () => {
    const result = await run(command('ban', { user: ids.member, reason: '  raid  ', delete_message_days: 1 }));
    expect(new Set(result.effects.map((e) => e.reason))).toEqual(new Set(['raid']));
  });
});

describe('member actions', () => {
  it('timeout: DM first, then the action, then the case with expiry and DM key', async () => {
    const result = await run(command('timeout', { user: ids.member, duration: '2h', reason: 'spam' }));
    const [dm, action, kase] = result.effects;
    expect(dm).toMatchObject({ kind: 'notifyUser', idempotencyKey: 'interaction-1:dm', userId: ids.member });
    expect(dm && 'text' in dm ? dm.text : '').not.toMatch(/\b(AI|bot|automat)/i);
    expect(action).toMatchObject({ kind: 'timeoutMember', durationMs: 7_200_000, idempotencyKey: 'interaction-1:timeout' });
    expect(kase).toMatchObject({
      kind: 'recordCase',
      idempotencyKey: 'interaction-1:case',
      dmKey: 'interaction-1:dm',
      case: { type: 'timeout', targetUserId: ids.member, actorId: ids.moderator, expiresAt: new Date('2026-01-01T02:00:00Z') },
      modLog: { channelId: ids.modLog },
    });
    expect(result.reply?.ephemeral).toBe(true);
  });

  it('rejects durations outside 1m to 28d', async () => {
    for (const duration of ['0m', '30s', '29d', 'soon', '5']) {
      expect((await run(command('timeout', { user: ids.member, duration, reason: 'x' }))).effects).toEqual([]);
    }
    expect(parseDuration('1d12h')).toBe(36 * 3_600_000);
  });

  it('ban: DM before the ban; can ban a user who is not in the server', async () => {
    const outsider = memberFacts({ inGuild: false, roleIds: [], highestRolePosition: 0 });
    const result = await run(command('ban', { user: ids.member, reason: 'raid', delete_message_days: 7 }, { members: { user: outsider } }));
    expect(result.effects.map((e) => e.kind)).toEqual(['notifyUser', 'banMember', 'recordCase']);
    expect(result.effects[1]).toMatchObject({ deleteMessageSeconds: 7 * 86_400 });
  });

  it('kick and timeout refuse a user who is not in the server', async () => {
    const outsider = memberFacts({ inGuild: false });
    for (const name of ['kick', 'timeout', 'untimeout', 'warn']) {
      expect((await run(command(name, { user: ids.member, duration: '1h', reason: 'x' }, { members: { user: outsider } }))).effects).toEqual([]);
    }
  });

  it('skips the DM when moderation.dm is off and records that on the case', async () => {
    const cfg = { ...config, modules: { moderation: { dm: false, channelControls: false } } };
    const result = await run(command('warn', { user: ids.member, reason: 'spam' }), cfg);
    expect(result.effects.map((e) => e.kind)).toEqual(['recordCase']);
    expect(result.effects[0]).toMatchObject({ case: { metadata: { dm: 'skipped' } } });
    expect(result.effects[0]).not.toHaveProperty('dmKey');
  });

  it('unban needs a user ID and records a case', async () => {
    expect((await run(command('unban', { user_id: 'nobody', reason: 'x' }))).effects).toEqual([]);
    const result = await run(command('unban', { user_id: ids.member, reason: 'appeal accepted' }));
    expect(result.effects.map((e) => e.kind)).toEqual(['unbanMember', 'recordCase']);
  });

  it('keeps @everyone in a reason from pinging in the mod-log and DM', async () => {
    const result = await run(command('warn', { user: ids.member, reason: '@everyone spam' }));
    for (const effect of result.effects) {
      const text = effect.kind === 'notifyUser' ? effect.text : effect.kind === 'recordCase' ? effect.modLog.summary : '';
      expect(text).not.toContain('@everyone');
    }
  });
});

describe('channel controls', () => {
  it('answer "not enabled" while modules.moderation.channelControls is off', async () => {
    for (const event of [
      command('slowmode', { channel: ids.channel, seconds: 10, reason: 'raid' }),
      command('lock', { channel: ids.channel, reason: 'raid' }),
      command('unlock', { channel: ids.channel, reason: 'raid' }),
    ]) {
      const result = await run(event);
      expect(result).toEqual({ effects: [], reply: { content: CHANNEL_CONTROLS_OFF, ephemeral: true } });
    }
  });

  it('emit the channel effect and a case when enabled', async () => {
    const cfg = { ...config, modules: { moderation: { dm: true, channelControls: true } } };
    const slow = await run(command('slowmode', { channel: ids.channel, seconds: 30, reason: 'raid' }), cfg);
    expect(slow.effects).toMatchObject([
      { kind: 'setSlowmode', channelId: ids.channel, seconds: 30 },
      { kind: 'recordCase', case: { type: 'slowmode', channelId: ids.channel, targetUserId: null } },
    ]);
    const lock = await run(command('lock', { channel: ids.channel, reason: 'raid' }), cfg);
    expect(lock.effects[0]).toMatchObject({ kind: 'setChannelLock', locked: true });
  });
});

describe('through the core planner', () => {
  it('dry-run applies nothing: no Discord action, no DM, no case; a marked mod-log line instead', async () => {
    const store = createMemoryStore();
    const result = await run(command('ban', { user: ids.member, reason: 'raid' }), { ...config, safety: { dryRun: true } });
    const plan = await execute(store, result.effects, { killSwitch: 'normal', dryRun: true });
    expect(plan.plan.run.map((e) => e.kind)).toEqual(['sendModLog']);
    expect(plan.plan.run[0]).toMatchObject({ idempotencyKey: 'dry-run:interaction-1:case', text: expect.stringMatching(/^\[DRY RUN\] Ban/) });
    expect(store.cases()).toEqual([]);
    expect(result.reply?.content).toMatch(/^Dry run:/);
  });

  it('full-stop skips a manual ban, and pause-automation does not', async () => {
    const result = await run(command('ban', { user: ids.member, reason: 'raid' }));
    expect((await execute(createMemoryStore(), result.effects, { killSwitch: 'full-stop', dryRun: false })).plan.run).toEqual([]);
    expect((await execute(createMemoryStore(), result.effects, { killSwitch: 'pause-automation', dryRun: false })).applied).toHaveLength(3);
  });

  it('a moderator can resume from full-stop: the change and its case pass', async () => {
    const store = createMemoryStore();
    await store.setKillSwitch('seed', { guildId: ids.guild, state: 'full-stop', actorId: ids.moderator });
    const result = await run(command('killswitch', { reason: 'all clear' }, { subcommand: 'resume' }), config, store);
    expect(result.effects.map((e) => e.kind)).toEqual(['setKillSwitch', 'recordCase']);
    expect(result.effects[1]).toMatchObject({ dependsOn: 'interaction-1:killswitch' });
    const { applied } = await execute(store, result.effects, { killSwitch: 'full-stop', dryRun: true });
    expect(applied).toHaveLength(2);
    expect(await store.getKillSwitch(ids.guild)).toBe('normal');
    expect(store.cases()).toMatchObject([{ type: 'killswitch', reason: 'all clear', metadata: { from: 'full-stop', to: 'normal' } }]);
  });

  it('in full-stop, a change other than resume is skipped, its case too', async () => {
    const store = createMemoryStore();
    await store.setKillSwitch('seed', { guildId: ids.guild, state: 'full-stop', actorId: ids.moderator });
    const result = await run(command('killswitch', { reason: 'quieter' }, { subcommand: 'pause-automation' }), config, store);
    expect((await execute(store, result.effects, { killSwitch: 'full-stop', dryRun: false })).plan.run).toEqual([]);
  });

  it('uses the configured starting state until a moderator sets one', async () => {
    const cfg = { ...config, safety: { killSwitch: 'pause-automation' as const } };
    expect((await run(command('killswitch', {}, { subcommand: 'status' }), cfg)).reply?.content).toMatch(/^Kill switch: pause-automation/);
    const resume = await run(command('killswitch', { reason: 'ok' }, { subcommand: 'resume' }), cfg);
    expect(resume.effects[1]).toMatchObject({ case: { metadata: { from: 'pause-automation', to: 'normal' } } });
  });

  it('kill-switch status reads the stored state and changes nothing', async () => {
    const result = await run(command('killswitch', {}, { subcommand: 'status' }));
    expect(result.effects).toEqual([]);
    expect(result.reply?.content).toMatch(/^Kill switch: normal/);
  });

  it('a replayed interaction does not create a second case or action', async () => {
    const store = createMemoryStore();
    const event = command('timeout', { user: ids.member, duration: '1h', reason: 'spam' });
    const first = await run(event, config, store);
    const replay = await run(event, config, store);
    expect(replay.effects).toEqual(first.effects);
    expect((await execute(store, first.effects)).applied).toHaveLength(3);
    const second = await execute(store, replay.effects);
    expect(second.applied).toEqual([]);
    expect([...second.status.values()]).toEqual(['duplicate', 'duplicate', 'skipped']);
    expect(store.cases()).toHaveLength(1);
  });

  it('records the case only if the action applied (dependsOn), never gated on the DM', async () => {
    for (const [name, options] of Object.entries(reasoned)) {
      const result = await run(command(name, { ...options, reason: 'x' }));
      const kase = result.effects.find((e) => e.kind === 'recordCase');
      const action = result.effects.find((e) => e.kind !== 'recordCase' && e.kind !== 'notifyUser');
      expect(kase?.dependsOn, name).toBe(action?.idempotencyKey);
    }
  });
});

describe('cases and notes', () => {
  it('/case, /cases and /note read through the port and only /note emits effects', async () => {
    const store = createMemoryStore();
    await execute(store, (await run(command('warn', { user: ids.member, reason: 'spam' }), config, store)).effects);

    const one = await run(command('case', { number: 1 }), config, store);
    expect(one.effects).toEqual([]);
    expect(one.reply?.content).toMatch(/Case #1\*\* · warn/);
    expect((await run(command('case', { number: 2 }), config, store)).reply?.content).toBe('There is no case #2.');

    const list = await run(command('cases', { user: ids.member }), config, store);
    expect(list.reply?.content).toMatch(/Latest 1 case/);

    const note = await run(command('note', { case: 1, text: 'Checked the link.' }, { interactionId: 'interaction-2' }), config, store);
    expect(note.effects.map((e) => e.kind)).toEqual(['addCaseNote', 'sendModLog']);
    await execute(store, note.effects);
    expect(store.notes()).toMatchObject([{ caseNumber: 1, text: 'Checked the link.' }]);
    expect((await run(command('note', { case: 9, text: 'x' }), config, store)).effects).toEqual([]);
  });
});
