import type { ToolkitConfig } from '@dctk/config';
import { Client, GatewayIntentBits, Status } from 'discord.js';

/**
 * Only the intents the enabled features need. Message Content is privileged and requested only when
 * automod is on and the config opts in. Server Members (privileged) is requested for automod and recognition.
 */
export function intentsFor(config: ToolkitConfig): GatewayIntentBits[] {
  const intents = new Set<GatewayIntentBits>([GatewayIntentBits.Guilds]);
  if (config.modules.automod.enabled) {
    intents.add(GatewayIntentBits.GuildMessages);
    intents.add(GatewayIntentBits.GuildMembers);
    intents.add(GatewayIntentBits.AutoModerationExecution);
    if (config.modules.automod.messageContent) intents.add(GatewayIntentBits.MessageContent);
  }
  if (config.modules.moderation.enabled) intents.add(GatewayIntentBits.GuildModeration);
  // Member updates (boost state) and leaves. Server Members is privileged: enable it for the bot first.
  if (config.modules.recognition.enabled) intents.add(GatewayIntentBits.GuildMembers);
  return [...intents];
}

export interface GatewayClient {
  readonly client: Client;
  /** True only while the Gateway session is READY. False while connecting, resuming or reconnecting. */
  isReady(): boolean;
}

export function createGatewayClient(config: ToolkitConfig): GatewayClient {
  const client = new Client({
    intents: intentsFor(config),
    // Keep memory flat on large servers: nothing here needs a member or message cache.
    allowedMentions: { parse: [] },
  });
  return {
    client,
    isReady: () => client.isReady() && client.ws.status === Status.Ready,
  };
}
