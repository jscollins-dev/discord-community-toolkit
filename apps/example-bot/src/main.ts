/**
 * Example composition. A real app swaps in its own config, a Postgres Store, and real rules/commands.
 *
 *   DISCORD_TOKEN=... node dist/main.js
 *
 * Uses the in-memory store, so nothing survives a restart: for trying the toolkit, not for production.
 */
import { initialAutomodState, runAutomod, type AutomodState } from '@dctk/automod';
import { exampleConfig } from '@dctk/config/examples';
import { killSwitchOf, readPortOf, systemClock, type Effect, type MemberJoined, type MemberLeft, type MemberUpdated, type MessageCreated } from '@dctk/core';
import { createMemoryStore } from '@dctk/core/testing';
import {
  attachGatewayEvents,
  createDiscordJsPort,
  createExecutor,
  createGatewayClient,
  formatSafeError,
  safeError,
  startReadyz,
} from '@dctk/discord-node';
import { handleBoostEvent } from '@dctk/recognition';
import { queueButtons, queueText } from '@dctk/reports';

const token = process.env['DISCORD_TOKEN'];
if (!token) {
  console.error('Set DISCORD_TOKEN to run the example bot.');
  process.exit(1);
}

const config = exampleConfig;
// In memory: a restart only resets the automod windows.
let automodState: AutomodState = initialAutomodState;
const store = createMemoryStore();
const gateway = createGatewayClient(config);
const executor = createExecutor({
  discord: createDiscordJsPort(gateway.client),
  store,
  // A moderator's stored change wins; until there is one, the configured starting state applies.
  mode: async () => ({ killSwitch: await killSwitchOf(store, config.guildId, config.safety.killSwitch), dryRun: config.safety.dryRun }),
  // Report cards are rendered from the stored report, so every post and edit shows its latest state and buttons.
  reportQueue: {
    channelId: config.channels.reports,
    render: (report) => ({ content: queueText(report), buttons: queueButtons(report.reportId, report.status) }),
  },
});

// Joins and messages take the same automated path: rules, then the executor (kill switch, dry-run, idempotency).
// Metadata only for the configured guild; message text only if the config opts in, never stored.
const runAutomated = async (effects: readonly Effect[]) => {
  const result = await executor.execute(effects, 'automated');
  for (const o of result.outcomes) if (o.error !== undefined) console.error(formatSafeError(safeError(`automated effect ${o.effect.kind}`, o.error)));
};
const automod = (event: MessageCreated | MemberJoined) => {
  const result = runAutomod(automodState, event, config, new Date());
  automodState = result.state;
  return runAutomated(result.effects);
};
// Booster recognition: member updates and leaves, one at a time so a member's end and restart stay in order.
// Automated, so pause-automation and full-stop skip both the thank-you and the record.
let recognitionChain: Promise<unknown> = Promise.resolve();
const recognition = (event: MemberUpdated | MemberLeft) => {
  const next = recognitionChain.then(async () =>
    runAutomated(await handleBoostEvent(event, { config, clock: systemClock, read: readPortOf(store) })),
  );
  recognitionChain = next.catch(() => undefined);
  return next;
};
attachGatewayEvents(gateway.client, config, {
  ...(config.modules.automod.enabled ? { onMessageCreated: automod, onMemberJoined: automod } : {}),
  ...(config.modules.recognition.enabled ? { onMemberUpdated: recognition, onMemberLeft: recognition } : {}),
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
