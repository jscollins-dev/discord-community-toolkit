import type { KillSwitchState, Snowflake } from '@dctk/core';

/**
 * The part of the toolkit config the moderation handlers read. Declared here (structurally) because feature
 * packages import only @dctk/core; the app passes its whole validated config, which satisfies this shape.
 */
export interface ModerationConfig {
  readonly channels: { readonly modLog: Snowflake };
  /** lockExempt: roles that keep posting in a locked channel, besides the moderators. */
  readonly roles: { readonly moderators: readonly Snowflake[]; readonly lockExempt?: readonly Snowflake[] };
  readonly modules: {
    readonly moderation: {
      /** Best-effort DM to the affected member. */
      readonly dm: boolean;
      /** Slowmode and lock/unlock. Off: those commands answer that they are not enabled. */
      readonly channelControls: boolean;
    };
  };
  /**
   * dryRun only words the reply (the planner enforces it). killSwitch is the starting state, used until a moderator
   * sets one.
   */
  readonly safety?: { readonly dryRun?: boolean; readonly killSwitch?: KillSwitchState };
}
