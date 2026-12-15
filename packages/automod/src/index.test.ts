import { isPunitive, planEffects, type Effect, type MemberJoined, type MessageCreated } from '@dctk/core';
import { describe, expect, it } from 'vitest';
import { at, config, ids, join, message } from './fixtures.js';
import { initialAutomodState, runAutomod, type AutomodConfig, type AutomodState } from './index.js';

/** Feeds events in order and collects every effect, as the app would. */
function feed(events: readonly (MessageCreated | MemberJoined)[], cfg: AutomodConfig = config, start: AutomodState = initialAutomodState) {
  let state = start;
  const effects: Effect[] = [];
  for (const event of events) {
    const now = event.kind === 'member.joined' ? event.joinedAt : event.createdAt;
    const result = runAutomod(state, event, cfg, now);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const ALLOWED = new Set(['recordCase', 'setSlowmode']);
const expectAlertsOnly = (effects: readonly Effect[]) => {
  for (const effect of effects) {
    expect(isPunitive(effect), effect.kind).toBe(false);
    expect(ALLOWED.has(effect.kind), effect.kind).toBe(true);
  }
};

describe('join burst', () => {
  it('alerts once when joins reach the threshold within the window', () => {
    const { effects } = feed(Array.from({ length: 15 }, (_, n) => join(n)));
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      kind: 'recordCase',
      idempotencyKey: 'join-9:automod:join-burst:case',
      case: { type: 'automod-alert', ruleId: 'join-burst', actorId: null, targetUserId: null, metadata: { suggestion: 'consider /slowmode or /lock' } },
      modLog: { channelId: ids.modLog },
    });
  });

  it('does not alert below the threshold or when joins are spread out', () => {
    expect(feed(Array.from({ length: 9 }, (_, n) => join(n))).effects).toEqual([]);
    expect(feed(Array.from({ length: 20 }, (_, n) => ({ ...join(n), joinedAt: at(n * 7) }))).effects).toEqual([]);
  });

  it('alerts again in a later window', () => {
    const burst = (offset: number) => Array.from({ length: 10 }, (_, n) => ({ ...join(offset + n), joinedAt: at(offset + n) }));
    expect(feed([...burst(0), ...burst(200)]).effects).toHaveLength(2);
  });

  it('counts a replayed join once', () => {
    const joins = Array.from({ length: 9 }, (_, n) => join(n));
    expect(feed([...joins, join(8), join(8)]).effects).toEqual([]);
  });

  it('emits a live slowmode only with liveSlowmode, slowmodeSeconds > 0, target channels and channel controls on', () => {
    const events = Array.from({ length: 10 }, (_, n) => join(n));
    const withSlowmode = (slowmodeSeconds: number, slowmodeChannelIds: string[], channelControls = true, liveSlowmode = true): AutomodConfig => ({
      ...config,
      modules: {
        automod: { ...config.modules.automod, joinBurst: { ...config.modules.automod.joinBurst, slowmodeSeconds, slowmodeChannelIds, liveSlowmode } },
        moderation: { channelControls },
      },
    });
    expect(feed(events, withSlowmode(0, [ids.channels[0]])).effects.map((e) => e.kind)).toEqual(['recordCase']);
    expect(feed(events, withSlowmode(30, [])).effects.map((e) => e.kind)).toEqual(['recordCase']);
    expect(feed(events, withSlowmode(30, [ids.channels[0]], false)).effects.map((e) => e.kind)).toEqual(['recordCase']);

    // Without the separate opt-in, a non-dry-run plan still applies nothing: the alert only suggests the slowmode.
    const suggestedOnly = feed(events, withSlowmode(30, [ids.channels[0]], true, false)).effects;
    expect(suggestedOnly.map((e) => e.kind)).toEqual(['recordCase']);
    expect(planEffects(suggestedOnly, { mode: { killSwitch: 'normal', dryRun: false }, origin: 'automated' }).run.map((e) => e.kind)).toEqual(['recordCase']);
    expect(suggestedOnly[0]).toMatchObject({ modLog: { summary: expect.stringContaining(`slowmode 30s suggested in <#${ids.channels[0]}>`) } });
    const on = feed(events, withSlowmode(30, [ids.channels[0]])).effects;
    expect(on[1]).toMatchObject({ kind: 'setSlowmode', channelId: ids.channels[0], seconds: 30 });
    const alert = on[0];
    if (alert?.kind !== 'recordCase') throw new Error('no alert');
    expect(alert.modLog.summary).toContain('suggested');
    expect(alert.modLog.summary).not.toMatch(/applied/i);

    // The slowmode is external: dry-run and pause-automation stop it.
    expect(planEffects(on, { mode: { killSwitch: 'normal', dryRun: true }, origin: 'automated', isDone: () => false }).run.map((e) => e.kind)).toEqual(['sendModLog']);
    expect(planEffects(on, { mode: { killSwitch: 'pause-automation', dryRun: false }, origin: 'automated', isDone: () => false }).run).toEqual([]);
  });
});

describe('rapid posting', () => {
  it('alerts once per member per window when messages span enough channels', () => {
    const { effects } = feed(Array.from({ length: 20 }, (_, n) => message(n, { createdAt: at(n / 2) })));
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({ case: { ruleId: 'rapid-posting', targetUserId: ids.member, metadata: { suggestion: 'consider /timeout' } } });
  });

  it('does not alert for many messages in a single channel', () => {
    const events = Array.from({ length: 20 }, (_, n) => message(n, { channelId: ids.channels[0], createdAt: at(n / 2) }));
    expect(feed(events).effects).toEqual([]);
  });

  it('alerts again after the window has passed', () => {
    const wave = (offset: number) => Array.from({ length: 8 }, (_, n) => message(offset + n, { createdAt: at(offset + n) }));
    expect(feed([...wave(0), ...wave(100)]).effects).toHaveLength(2);
  });

  it('tracks members separately and ignores bots', () => {
    const mixed = Array.from({ length: 16 }, (_, n) => message(n, { authorId: n % 2 ? ids.member : ids.other, createdAt: at(n) }));
    expect(feed(mixed).effects).toEqual([]);
    const bots = Array.from({ length: 20 }, (_, n) => message(n, { authorIsBot: true, createdAt: at(n / 2) }));
    expect(feed(bots).effects).toEqual([]);
  });

  it('forgets members who went quiet', () => {
    const { state } = feed([message(0, { authorId: ids.other }), message(100, { createdAt: at(100) })]);
    expect([...state.rapidPosting.posts.keys()]).toEqual([ids.member]);
  });
});

describe('mass mention', () => {
  it('alerts at the threshold, once per member per window', () => {
    const events = [message(0, { mentionCount: 9 }), message(1, { mentionCount: 10 }), message(2, { mentionCount: 25, createdAt: at(30) }), message(3, { mentionCount: 25, createdAt: at(61) })];
    const { effects } = feed(events);
    expect(effects.map((e) => e.idempotencyKey)).toEqual(['msg-1:automod:mass-mention:case', 'msg-3:automod:mass-mention:case']);
    expect(effects[0]).toMatchObject({ case: { ruleId: 'mass-mention', metadata: { mentions: 10, threshold: 10 } } });
  });
});

describe('join-burst alert length', () => {
  it('names at most five channels and counts the rest, staying well under 2000 characters', () => {
    const many = Array.from({ length: 100 }, (_, n) => `1000000000000020${String(n).padStart(2, '0')}`);
    const cfg: AutomodConfig = {
      ...config,
      modules: { ...config.modules, automod: { ...config.modules.automod, joinBurst: { ...config.modules.automod.joinBurst, slowmodeSeconds: 30, slowmodeChannelIds: many } } },
    };
    const [alert] = feed(Array.from({ length: 10 }, (_, n) => join(n)), cfg).effects;
    if (alert?.kind !== 'recordCase') throw new Error('no alert');
    expect(alert.modLog.summary).toContain('and 95 more');
    expect(alert.modLog.summary.match(/<#/g)).toHaveLength(5);
    expect(alert.modLog.summary.length).toBeLessThan(1000);
  });
});

describe('stale replays', () => {
  it('a replay exactly at the window cutoff is expired and does not start a quiet period', () => {
    const replay = runAutomod(initialAutomodState, message(1, { mentionCount: 50, createdAt: at(0) }), config, at(60));
    expect(replay.effects).toEqual([]);
    expect(runAutomod(replay.state, message(2, { mentionCount: 50, createdAt: at(60.001) }), config, at(60.001)).effects).toHaveLength(1);
  });

  it('an old message replayed after its window is not counted and cannot trigger an alert', () => {
    // 7 fresh messages across channels, then a replay of a message from 10 minutes ago: still under the threshold.
    const fresh = Array.from({ length: 7 }, (_, n) => message(n, { createdAt: at(600 + n) }));
    const old = message(99, { createdAt: at(0) });
    let state = feed(fresh).state;
    const replay = runAutomod(state, old, config, at(607));
    expect(replay.effects).toEqual([]);
    state = replay.state;
    expect(state.rapidPosting.posts.get(ids.member)).toHaveLength(7);
    expect(runAutomod(state, message(8, { createdAt: at(608) }), config, at(608)).effects).toHaveLength(1);
  });

  it('a stale mass-mention replay neither alerts nor blocks a fresh alert', () => {
    const replay = runAutomod(initialAutomodState, message(1, { mentionCount: 50, createdAt: at(0) }), config, at(600));
    expect(replay.effects).toEqual([]);
    expect(replay.state.massMention.quietUntil.size).toBe(0);
    expect(runAutomod(replay.state, message(2, { mentionCount: 50, createdAt: at(600) }), config, at(600)).effects).toHaveLength(1);
  });

  it('a stale join replay is not counted', () => {
    const joins = Array.from({ length: 9 }, (_, n) => ({ ...join(n), joinedAt: at(600 + n) }));
    const { state } = feed(joins);
    expect(runAutomod(state, { ...join(50), joinedAt: at(0) }, config, at(609)).effects).toEqual([]);
  });

  it('expired mention quiet periods are pruned on ordinary messages', () => {
    const { state } = feed([message(1, { mentionCount: 50, createdAt: at(0) })]);
    expect(state.massMention.quietUntil.size).toBe(1);
    const later = runAutomod(state, message(2, { authorId: ids.other, createdAt: at(120) }), config, at(120));
    expect(later.state.massMention.quietUntil.size).toBe(0);
  });
});

describe('automod output', () => {
  it('is alerts only: never a timeout, kick, ban or delete, and never message text', () => {
    const events = [
      ...Array.from({ length: 30 }, (_, n) => join(n)),
      ...Array.from({ length: 30 }, (_, n) => message(n, { mentionCount: 50, content: 'SECRET-TEXT', createdAt: at(n / 3) })),
    ];
    const cfg: AutomodConfig = {
      ...config,
      modules: {
        automod: { ...config.modules.automod, joinBurst: { ...config.modules.automod.joinBurst, slowmodeSeconds: 10, slowmodeChannelIds: [ids.channels[0]], liveSlowmode: true } },
        moderation: { channelControls: true },
      },
    };
    const { effects } = feed(events, cfg);
    expect(effects.length).toBeGreaterThan(0);
    expectAlertsOnly(effects);
    expect(JSON.stringify(effects)).not.toContain('SECRET-TEXT');
  });

  it('is paused by pause-automation and full-stop', () => {
    const { effects } = feed(Array.from({ length: 10 }, (_, n) => join(n)));
    for (const killSwitch of ['pause-automation', 'full-stop'] as const) {
      expect(planEffects(effects, { mode: { killSwitch, dryRun: false }, origin: 'automated', isDone: () => false }).run).toEqual([]);
    }
  });
});
