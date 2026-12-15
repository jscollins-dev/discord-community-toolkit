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
        /** Slowmode to suggest on a burst. 0 = alert only. */
        readonly slowmodeSeconds: number;
        /** Channels the slowmode goes on. A join has no channel of its own. Empty = alert only. */
        readonly slowmodeChannelIds: readonly Snowflake[];
        /**
         * Emit the slowmode as a live effect. Off (the default), the alert only suggests it. Needs the server owner's
         * separate approval: automated actions beyond alerts are approved on their own, after dry-run review.
         */
        readonly liveSlowmode: boolean;
      };
      readonly rapidPosting: { readonly messages: number; readonly distinctChannels: number; readonly windowSeconds: number };
      /** At most one alert per member per window. */
      readonly massMention: { readonly mentions: number; readonly windowSeconds: number };
    };
    /** The join-burst slowmode is a channel change, so it is emitted only with channel controls on. */
    readonly moderation: { readonly channelControls: boolean };
  };
}
