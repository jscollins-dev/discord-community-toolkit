import type { Snowflake } from '@dctk/core';

/**
 * The part of the toolkit config recognition reads. Declared structurally because feature packages import only
 * @dctk/core; the app's validated config satisfies it.
 */
export interface RecognitionConfig {
  /** Where a dry-run thank-you is shown instead, with the marker. */
  readonly channels: { readonly modLog: Snowflake };
  readonly modules: {
    readonly recognition: {
      readonly enabled: boolean;
      /** The channel new boosters are thanked in. Required when enabled. */
      readonly boosts: { readonly channelId?: Snowflake | undefined };
    };
  };
}
