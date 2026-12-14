# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository (**Security → Report a vulnerability**).
Please do not open a public issue for security problems.

## Defaults the toolkit keeps

- **No Administrator.** The bot's invite permissions are computed from the enabled features
  (`permissionsFor` in `@dctk/core`), and requesting Administrator throws.
- **Message Content off by default.** It is a privileged intent; enable it only for automod rules that
  need message text. Text is evaluated in memory and never stored.
- **Moderator checks happen in the handler** (with the Phase 1 commands). Discord's command permissions
  can be changed by server admins, so moderation commands will re-check the configured moderator roles
  themselves.
- **Every action needs a reason**, and the reason is sent to Discord's audit log.
- **Kill switch.** `pause-automation` stops automated punitive actions; `full-stop` stops everything.
  Both take effect on the next event, without a redeploy.
- **Idempotent effects.** A replayed Gateway event cannot apply the same action twice.
- **`/readyz` listens on localhost only.**

## Running your own bot

- Keep the bot token and database credentials out of your repository: environment or root-only files on
  the server.
- Give the bot's role only the permissions it asks for, and place it above the roles it manages and below
  your staff roles.
- Use Discord's native AutoMod as the first line of defence; it keeps working if your bot is down.
