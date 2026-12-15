import { componentCustomId, type ButtonStyle, type ComponentSpec, type MessageButton } from '@dctk/core';
import {
  ButtonStyle as DiscordButtonStyle,
  ComponentType,
  TextInputStyle,
  type APIActionRowComponent,
  type APIButtonComponentWithCustomId,
  type APIModalInteractionResponseCallbackData,
} from 'discord.js';

const BUTTON_STYLE: Readonly<Record<ButtonStyle, APIButtonComponentWithCustomId['style']>> = {
  primary: DiscordButtonStyle.Primary,
  secondary: DiscordButtonStyle.Secondary,
  success: DiscordButtonStyle.Success,
  danger: DiscordButtonStyle.Danger,
};

const BUTTONS_PER_ROW = 5;
const MAX_ROWS = 5;

/** Buttons as Discord action rows, five to a row. An empty list gives no rows, which clears a message's buttons. */
export function buttonRows(buttons: readonly MessageButton[]): APIActionRowComponent<APIButtonComponentWithCustomId>[] {
  if (buttons.length > BUTTONS_PER_ROW * MAX_ROWS) throw new Error(`at most ${BUTTONS_PER_ROW * MAX_ROWS} buttons per message`);
  const rows: APIActionRowComponent<APIButtonComponentWithCustomId>[] = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({
      type: ComponentType.ActionRow,
      components: buttons.slice(i, i + BUTTONS_PER_ROW).map((b) => ({
        type: ComponentType.Button,
        custom_id: b.customId,
        label: b.label,
        style: BUTTON_STYLE[b.style],
      })),
    });
  }
  return rows;
}

type ModalSpec = Extract<ComponentSpec, { kind: 'modal' }>;

/** A modal spec as Discord JSON. Its custom_id carries arg (for example the report a button belonged to). */
export function modalJson(spec: ModalSpec, arg: string): APIModalInteractionResponseCallbackData {
  return {
    custom_id: componentCustomId(spec.id, arg),
    title: spec.title,
    components: spec.fields.map((field) => ({
      type: ComponentType.Label,
      label: field.label,
      component: {
        type: ComponentType.TextInput,
        custom_id: field.id,
        style: field.style === 'short' ? TextInputStyle.Short : TextInputStyle.Paragraph,
        required: field.required,
        ...(field.maxLength !== undefined ? { max_length: field.maxLength } : {}),
      },
    })),
  };
}
