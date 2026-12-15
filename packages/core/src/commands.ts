/**
 * Commands and components as data. Feature packages export these specs; the adapter turns them into Discord's
 * registration JSON and routes interactions back as CommandInvoked / ComponentInvoked events.
 */

export type CommandOptionType = 'string' | 'integer' | 'boolean' | 'user' | 'channel';

export interface CommandOptionSpec {
  readonly name: string;
  readonly description: string;
  readonly type: CommandOptionType;
  readonly required?: boolean;
  /** string and integer options only. */
  readonly choices?: readonly { readonly name: string; readonly value: string | number }[];
  /** integer options only. */
  readonly minValue?: number;
  readonly maxValue?: number;
  /** string options only. */
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface SubcommandSpec {
  readonly name: string;
  readonly description: string;
  readonly options?: readonly CommandOptionSpec[];
}

/**
 * moderator: registered hidden from members without moderation permissions. Discord's setting can be changed by
 * server admins, so the handler's moderator-role check is the real guard.
 * everyone: any member, such as /report.
 */
export type CommandAccess = 'moderator' | 'everyone';

/** A slash command. Give options or subcommands, not both. */
export interface CommandSpec {
  readonly name: string;
  readonly description: string;
  readonly access: CommandAccess;
  readonly options?: readonly CommandOptionSpec[];
  readonly subcommands?: readonly SubcommandSpec[];
}

export type ButtonStyle = 'primary' | 'secondary' | 'success' | 'danger';

/** A button on a message the bot posts. customId comes from componentCustomId(). */
export interface MessageButton {
  readonly customId: string;
  readonly label: string;
  readonly style: ButtonStyle;
}

export interface ModalFieldSpec {
  readonly id: string;
  readonly label: string;
  readonly style: 'short' | 'paragraph';
  readonly required: boolean;
  readonly maxLength?: number;
}

/**
 * A component a feature handles. A button with opensModal is answered by the adapter with that modal (carrying
 * the button's argument); the modal's submit then reaches the handler with its field values.
 */
export type ComponentSpec =
  | { readonly kind: 'button'; readonly id: string; readonly opensModal?: string }
  | { readonly kind: 'modal'; readonly id: string; readonly title: string; readonly fields: readonly ModalFieldSpec[] };

const COMPONENT_ID = /^[a-z][a-z0-9.-]{0,39}$/;
const MAX_CUSTOM_ID = 100;

/** Builds a Discord custom_id: the component's id and one argument, such as a report ID. */
export function componentCustomId(id: string, arg: string): string {
  if (!COMPONENT_ID.test(id)) throw new Error(`invalid component id "${id}"`);
  const customId = `${id}:${arg}`;
  if (customId.length > MAX_CUSTOM_ID) throw new Error(`custom_id longer than ${MAX_CUSTOM_ID} characters`);
  return customId;
}

/** Splits a custom_id built by componentCustomId(). Undefined for anything else. */
export function parseComponentCustomId(customId: string): { readonly id: string; readonly arg: string } | undefined {
  const at = customId.indexOf(':');
  if (at < 0) return undefined;
  const id = customId.slice(0, at);
  return COMPONENT_ID.test(id) ? { id, arg: customId.slice(at + 1) } : undefined;
}
