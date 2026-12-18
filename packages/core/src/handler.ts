import type { Effect } from './effects.js';
import type { CommandInvoked, CommunityEvent, ComponentInvoked } from './events.js';
import type { Clock, ReadPort } from './ports.js';

export interface HandlerContext<Config> {
  readonly config: Config;
  readonly clock: Clock;
}

/** Feature logic: event in, effects out. No I/O. */
export type Handler<E extends CommunityEvent, Config = unknown> = (
  event: E,
  ctx: HandlerContext<Config>,
) => readonly Effect[] | Promise<readonly Effect[]>;

/** Context for handlers that read stored state: config, clock, and read-only access to the store. */
export interface InteractionContext<Config> extends HandlerContext<Config> {
  readonly read: ReadPort;
}

/** The same context, for Gateway event handlers that read stored state (such as recognition's boost handler). */
export type EventContext<Config> = InteractionContext<Config>;

/**
 * The interaction's answer. The handler cannot know whether its effects will apply (the kill switch, a failed
 * action, a report folded by the store), so the dispatcher may replace it based on the executor's outcomes, and
 * answers "the bot is in full-stop" itself without calling the handler, except for status and resume.
 */
export interface HandlerReply {
  readonly content: string;
  readonly ephemeral: boolean;
}

export interface HandlerResult {
  readonly effects: readonly Effect[];
  readonly reply?: HandlerReply;
}

/**
 * Handles one slash command. Pure apart from reads through ctx.read: no discord.js, no database, no Node.
 * Refusals (missing role, hierarchy) are an ephemeral reply with no effects.
 */
export type CommandHandler<Config = unknown> = (
  event: CommandInvoked,
  ctx: InteractionContext<Config>,
) => HandlerResult | Promise<HandlerResult>;

/** Handles a button press or modal submit. Same rules as CommandHandler. */
export type ComponentHandler<Config = unknown> = (
  event: ComponentInvoked,
  ctx: InteractionContext<Config>,
) => HandlerResult | Promise<HandlerResult>;
