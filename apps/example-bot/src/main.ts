/**
 * Example composition. A real app swaps in its own config, a Postgres Store, and real rules/commands.
 *
 *   DISCORD_TOKEN=... node dist/main.js
 *
 * Uses the in-memory store, so nothing survives a restart: for trying the toolkit, not for production.
 */
import { evaluateMessage, type AutomodRule } from '@dctk/automod';
import { exampleConfig } from '@dctk/config/examples';
import { killSwitchOf, systemClock, type MessageCreated } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import { createDiscordJsPort, createExecutor, createGatewayClient, startReadyz } from '@dctk/discord-node';
import { Events } from 'discord.js';

const token = process.env['DISCORD_TOKEN'];
if (!token) {
  console.error('Set DISCORD_TOKEN to run the example bot.');
  process.exit(1);
}

const config = exampleConfig;
const rules: readonly AutomodRule[] = []; // Phase 1 adds the real rules.
const store = createMemoryStore();
const gateway = createGatewayClient(config);
const executor = createExecutor({
  discord: createDiscordJsPort(gateway.client),
  store,
  // A moderator's stored change wins; until there is one, the configured starting state applies.
  mode: async () => ({ killSwitch: await killSwitchOf(store, config.guildId, config.safety.killSwitch), dryRun: config.safety.dryRun }),
});

gateway.client.on(Events.MessageCreate, (message) => {
  if (!message.inGuild() || message.guildId !== config.guildId) return;
  const event: MessageCreated = {
    kind: 'message.created',
    eventId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    authorIsBot: message.author.bot,
    // Empty unless the Message Content intent is on; never stored.
    ...(config.modules.automod.messageContent ? { content: message.content } : {}),
    mentionCount: message.mentions.users.size + message.mentions.roles.size,
    createdAt: message.createdAt,
  };
  const effects = evaluateMessage(rules, event, { config, clock: systemClock });
  void executor.execute(effects, 'automated').then((result) => {
    for (const { effect, error } of result.failed) console.error(`effect ${effect.kind} failed`, error);
  });
});

const readyz = await startReadyz({
  port: Number(process.env['READYZ_PORT'] ?? 8787),
  checks: { gateway: gateway.isReady, database: () => true },
});

const shutdown = async () => {
  await readyz.close();
  await gateway.client.destroy();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

await gateway.client.login(token);
