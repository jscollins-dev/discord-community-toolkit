import type { Effect } from './effects.js';
import type { CommunityEvent } from './events.js';
import type { Clock } from './ports.js';

export interface HandlerContext<Config> {
  readonly config: Config;
  readonly clock: Clock;
}

/** Feature logic: event in, effects out. No I/O. */
export type Handler<E extends CommunityEvent, Config = unknown> = (
  event: E,
  ctx: HandlerContext<Config>,
) => readonly Effect[] | Promise<readonly Effect[]>;
