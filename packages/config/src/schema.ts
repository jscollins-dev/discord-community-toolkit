import { z } from 'zod';

const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord ID (17-20 digits)');

export const toolkitConfigSchema = z.strictObject({
  guildId: snowflake,
  /** Channels by purpose, not by name, so a server can rename channels freely. */
  channels: z.strictObject({
    modLog: snowflake,
    reports: snowflake,
  }),
  roles: z.strictObject({
    /** Members with any of these roles may run moderation commands. Checked in the handler, not only by Discord. */
    moderators: z.array(snowflake).min(1),
  }),
  modules: z.strictObject({
    automod: z
      .strictObject({
        enabled: z.boolean().default(false),
        /**
         * Reading message text needs Discord's privileged Message Content intent. Off by default; when on,
         * content is evaluated in memory and never stored.
         */
        messageContent: z.boolean().default(false),
      })
      .prefault({}),
    moderation: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
    reports: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
  }),
  safety: z
    .strictObject({
      /** Starting state of the kill switch. Moderators can change it at runtime. */
      killSwitch: z.enum(['off', 'pause-automation', 'full-stop']).default('off'),
      /** Plan every effect but apply none. Use for a first run in a new server. */
      dryRun: z.boolean().default(false),
    })
    .prefault({}),
});

export type ToolkitConfigInput = z.input<typeof toolkitConfigSchema>;
export type ToolkitConfig = z.output<typeof toolkitConfigSchema>;

/** Validates a config and fills defaults. Throws with every problem listed. */
export function defineConfig(input: ToolkitConfigInput): ToolkitConfig {
  const result = toolkitConfigSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid toolkit config:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
