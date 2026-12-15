import { Permission, type DiscordPort, type Effect } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import { exampleConfig } from '@dctk/config/examples';
import { GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { createExecutor } from './executor.js';
import { intentsFor } from './gateway.js';
import { startReadyz } from './readyz.js';

describe('core permission bits', () => {
  it('match discord.js', () => {
    for (const [name, bit] of Object.entries(Permission)) {
      expect(bit, name).toBe(PermissionFlagsBits[name as keyof typeof PermissionFlagsBits]);
    }
  });
});

describe('intentsFor', () => {
  it('does not request Message Content unless the config opts in', () => {
    expect(intentsFor(exampleConfig)).not.toContain(GatewayIntentBits.MessageContent);
    const optedIn = { ...exampleConfig, modules: { ...exampleConfig.modules, automod: { ...exampleConfig.modules.automod, enabled: true, messageContent: true } } };
    expect(intentsFor(optedIn)).toContain(GatewayIntentBits.MessageContent);
  });
});

describe('executor', () => {
  const calls: string[] = [];
  const discord: DiscordPort = {
    deleteMessage: async () => void calls.push('delete'),
    timeoutMember: async () => void calls.push('timeout'),
    kickMember: async () => void calls.push('kick'),
    banMember: async () => void calls.push('ban'),
    sendMessage: async () => void calls.push('send'),
  };
  const timeout: Effect = { kind: 'timeoutMember', idempotencyKey: 'evt-1:timeout', reason: 'spam', guildId: 'g', userId: 'u', durationMs: 1000 };

  it('applies an effect once, even if the same event is replayed', async () => {
    calls.length = 0;
    const executor = createExecutor({ discord, store: createMemoryStore(), mode: async () => ({ killSwitch: 'normal', dryRun: false }) });
    await executor.execute([timeout], 'automated');
    const replay = await executor.execute([timeout], 'automated');
    expect(calls).toEqual(['timeout']);
    expect(replay.skipped[0]?.why).toBe('duplicate');
  });

  it('applies nothing punitive from automation while paused', async () => {
    calls.length = 0;
    const executor = createExecutor({ discord, store: createMemoryStore(), mode: async () => ({ killSwitch: 'pause-automation', dryRun: false }) });
    await executor.execute([timeout], 'automated');
    expect(calls).toEqual([]);
  });
});

describe('/readyz', () => {
  it('answers 200 only when every check passes', async () => {
    let gatewayReady = false;
    const server = await startReadyz({ port: 0, checks: { gateway: () => gatewayReady, database: async () => true } });
    try {
      const url = `http://127.0.0.1:${server.port}/readyz`;
      expect((await fetch(url)).status).toBe(503);
      gatewayReady = true;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
