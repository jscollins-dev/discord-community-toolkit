import type { Snowflake } from '@dctk/core';

/**
 * The part of the toolkit config the report handlers read. Declared structurally because feature packages import
 * only @dctk/core; the app's validated config satisfies it.
 */
export interface ReportsConfig {
  readonly channels: { readonly modLog: Snowflake; readonly reports: Snowflake };
  readonly roles: { readonly moderators: readonly Snowflake[] };
  readonly modules: {
    readonly reports: {
      /** Minimum time between two reports from the same member. */
      readonly cooldownSeconds: number;
      /** Reports on a member with an open report this recent fold into it. */
      readonly duplicateWindowSeconds: number;
    };
  };
  /** Only used to word replies and keep a dry-run escalation actionable; the planner enforces dry-run. */
  readonly safety?: { readonly dryRun?: boolean };
}
