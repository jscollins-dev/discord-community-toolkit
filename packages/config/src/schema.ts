import { z } from 'zod';

const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord ID (17-20 digits)');
const count = z.int().min(1).max(1_000);
const seconds = z.int().min(1).max(86_400);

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
    /**
     * Roles that keep posting in a locked channel, besides the moderator roles (which always do). Posting only:
     * these roles get no moderation commands from this list.
     */
    lockExempt: z.array(snowflake).default([]),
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
        /** Many joins in a short window: a staff alert, and an optional slowmode suggestion. */
        joinBurst: z
          .strictObject({
            joins: count.default(10),
            windowSeconds: seconds.default(60),
            /** Slowmode to suggest on a burst. 0 = do not suggest. Still an external effect: dry-run and pause apply. */
            slowmodeSeconds: z.int().min(0).max(21_600).default(0),
            /** Channels the slowmode suggestion names. A join has no channel of its own. Empty = no suggestion. */
            slowmodeChannelIds: z.array(snowflake).default([]),
            /**
             * Apply the slowmode automatically (still needs moderation.channelControls). Off, the alert only suggests
             * it. Automated actions beyond alerts need the server owner's separate approval after dry-run review, so
             * keep this off until that approval: turning dry-run off for manual moderation must not start it.
             */
            liveSlowmode: z.boolean().default(false),
          })
          .prefault({}),
        /** One member posting many messages across several channels in a short window. Metadata only. */
        rapidPosting: z
          .strictObject({
            messages: count.default(8),
            distinctChannels: count.default(3),
            windowSeconds: seconds.default(30),
          })
          .prefault({}),
        /** Mentions in one message, from the event's mention count. No message text is read. */
        massMention: z
          .strictObject({
            mentions: count.default(10),
            /** At most one alert per member in this window. */
            windowSeconds: seconds.default(60),
          })
          .prefault({}),
      })
      .prefault({}),
    moderation: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** Best-effort DM to the affected member. A failed DM never blocks the action. */
        dm: z.boolean().default(true),
        /**
         * Slowmode and lock/unlock. Needs Manage Channels and Manage Roles, which the bot does not get unless the
         * server owner approves; off, those commands answer that they are not enabled.
         */
        channelControls: z.boolean().default(false),
      })
      .prefault({}),
    reports: z
      .strictObject({
        enabled: z.boolean().default(true),
        /** Minimum time between two reports from the same member. */
        cooldownSeconds: z.int().min(0).max(86_400).default(300),
        /** Reports on a member with an open report this recent fold into it instead of a new queue item. */
        duplicateWindowSeconds: z.int().min(0).max(604_800).default(3_600),
      })
      .prefault({}),
    recognition: z
      .strictObject({
        /** Off by default. On, it needs the Server Members intent (privileged) for member updates. */
        enabled: z.boolean().default(false),
        /**
         * New server boosters get a thank-you in channelId, and every boost's start and end is recorded. The bot
         * needs only View Channel and Send Messages there. Mentions in the thank-you never ping.
         */
        boosts: z.strictObject({ channelId: snowflake.optional() }).prefault({}),
      })
      .prefault({})
      .refine((r) => !r.enabled || r.boosts.channelId !== undefined, {
        message: 'recognition.boosts.channelId is required when recognition is enabled',
        path: ['boosts', 'channelId'],
      }),
  }),
  safety: z
    .strictObject({
      /** Starting state of the kill switch. Moderators can change it at runtime. */
      killSwitch: z.enum(['normal', 'pause-automation', 'full-stop']).default('normal'),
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
