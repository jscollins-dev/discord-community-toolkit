import { systemClock } from '@dctk/core';
import { describe, expect, it } from 'vitest';
import { evaluateMessage, fixtures, type AutomodRule } from './index.js';

describe('evaluateMessage', () => {
  it('collects effects from every rule that matches', () => {
    const rule: AutomodRule = {
      id: 'mass-mentions',
      onMessage: (e) =>
        e.mentionCount > 10
          ? [{ kind: 'deleteMessage', idempotencyKey: `${e.eventId}:delete`, reason: 'mass mentions', guildId: e.guildId, channelId: e.channelId, messageId: e.messageId }]
          : [],
    };
    const ctx = { config: {}, clock: systemClock };
    expect(evaluateMessage([rule], fixtures.plainMessage, ctx)).toEqual([]);
    expect(evaluateMessage([rule], fixtures.massMention, ctx)).toHaveLength(1);
  });
});
