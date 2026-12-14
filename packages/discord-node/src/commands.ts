import {
  REST,
  Routes,
  type ChatInputCommandInteraction,
  type Interaction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';

export interface SlashCommand {
  readonly data: RESTPostAPIChatInputApplicationCommandsJSONBody;
  execute(interaction: ChatInputCommandInteraction): Promise<void>;
}

/** Registers commands for one guild. Guild commands update instantly; global ones can take an hour. */
export async function registerGuildCommands(opts: {
  token: string;
  applicationId: string;
  guildId: string;
  commands: readonly SlashCommand[];
}): Promise<void> {
  const rest = new REST().setToken(opts.token);
  await rest.put(Routes.applicationGuildCommands(opts.applicationId, opts.guildId), {
    body: opts.commands.map((c) => c.data),
  });
}

/** Routes chat-input interactions to their command by name. Unknown commands get a private reply. */
export function createCommandRouter(commands: readonly SlashCommand[]): (interaction: Interaction) => Promise<void> {
  const byName = new Map(commands.map((c) => [c.data.name, c]));
  return async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const command = byName.get(interaction.commandName);
    if (!command) {
      await interaction.reply({ content: 'Unknown command.', flags: 'Ephemeral' });
      return;
    }
    await command.execute(interaction);
  };
}
