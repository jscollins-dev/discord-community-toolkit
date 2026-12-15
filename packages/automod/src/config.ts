import type { Snowflake } from '@dctk/core';

/**
 * The part of the toolkit config the automod rules read. Declared structurally because feature packages import
 * only @dctk/core; the app's validated config satisfies it.
 */
export interface AutomodConfig {
  readonly channels: { readonly modLog: Snowflake };
  readonly modules: {
    readonly automod: {
      readonly joinBurst: {
        readonly joins: number;
        readonly windowSeconds: number;
        /** Slowmode to apply on a burst. 0 = alert only. */
        readonly slowmodeSeconds: number;
        /**
         * Channels the slowmode goes on. A join has no channel, so with none listed no slowmode is emitted even
         * when slowmodeSeconds > 0. Not in the toolkit config schema yet; see the PR notes.
         */
        readonly slowmodeChannelIds?: readonly Snowflake[];
      };
      readonly rapidPosting: { readonly messages: number; readonly distinctChannels: number; readonly windowSeconds: number };
      readonly massMention: {
        readonly mentions: number;
        /** At most one alert per member per window. Defaults to 60 seconds; not in the config schema yet. */
        readonly windowSeconds?: number;
      };
    };
  };
}
