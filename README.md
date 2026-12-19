# discord-community-toolkit

A reusable toolkit for running a Discord community: moderation first, then the operations a growing
community needs. TypeScript, Node, discord.js on the Gateway, Postgres through Drizzle.

**Status: scaffold.** The package structure, boundaries and core model are in place. Features are not
built yet; see the roadmap below.

## What it is for

- Automod for what Discord's native AutoMod does not cover (scam links, repeated messages across
  channels, join raids), alongside native AutoMod, never instead of it.
- Moderation actions with required reasons, numbered cases and a mod-log.
- A member reports queue.
- A kill switch that pauses automation or stops all actions, without a redeploy.
- Recognition (off by default): a thank-you for new server boosters in a channel you pick, and a record of who
  boosts and since when. The stored periods converge on Discord's `premium_since`: each member update is the truth
  for that member, so a stale event is undone by the next update (a wrongly closed boost is reopened, never thanked
  twice), and Gateway replays are dropped by session and sequence. After a fresh Gateway session (not a resume) it
  checks each open boost over the REST API to close what ended while the bot was away; that check only closes
  periods, and yields to any newer READY or member event. A boost it closes because the member now boosts since a
  later start is marked superseded and is never reopened, so a delayed update cannot bring it back. A member's boost
  start only moves forward: a boost that started before one already recorded for that member is never opened or
  reopened, and never thanked. Opening a boost caps an earlier period that was seen to end late at the new boost's
  start, so periods never overlap. Needs the privileged Server Members intent; no Message Content.

Later: account linking, role sync, applications, playtest sessions, bug reports and achievements.

## What it is not

- Not a hosted bot. You run your own Discord application with your own token and database.
- Not a chat archive. Message text is never stored (see [PRIVACY.md](PRIVACY.md)).
- Not an Administrator bot. It asks for the permissions the enabled features need, and no more.

## How it fits together

Feature code never talks to Discord or the database. A handler takes an event and returns
**effects**, a description of what should happen:

```
Gateway event → adapter → normalized event → feature handler → effects → planner → executor → Discord / database
```

The planner is a pure function in `core`. It decides which effects run, given:

- **the kill switch:** `normal` applies effects; `pause-automation` skips every automated effect (actions and
  alerts) while moderators keep working; `full-stop` skips everything except a moderator resuming to `normal`;
- **dry-run:** no member, channel or DM action is applied, and no case, escalation or intake mute is created; staff
  posts still go out marked `[DRY RUN]`, and report intake, claims, resolutions and notes stay live;
- **dependencies:** an effect can depend on an earlier one (a case on its ban) and is skipped if that one did not apply;
- **idempotency:** each effect key is claimed in the store before it is applied, so a replay (for example after a
  Gateway resume) or a concurrent duplicate is never applied twice;
- **reasons:** an effect without a reason is refused.

Because handlers are pure, every feature is tested with fixtures: no Discord, no database, no mocks of either.

## Packages

| Package | Role | May depend on |
|---|---|---|
| `@dctk/core` | Events, effects, planner, ports (`Store`, `DiscordPort`, `Clock`), permission calculation | nothing |
| `@dctk/config` | Config and blueprint schemas, validation, examples | zod |
| `@dctk/db` | Drizzle (Postgres) schema. Schema only: your app owns migrations | drizzle-orm |
| `@dctk/discord-node` | discord.js Gateway client, effect executor, slash-command plumbing, `/readyz` | core, config, discord.js, `node:http` and `node:net` (for `/readyz`) |
| `@dctk/automod` | Metadata automod rules (join burst, rapid posting, mass mention): staff alerts, never punitive | core |
| `@dctk/moderation` | Moderation slash commands, cases and notes, kill switch | core |
| `@dctk/reports` | `/report` intake and the staff report queue | core |
| `@dctk/recognition` | Booster thank-yous in a members' channel, and a record of who boosts and since when | core |
| `apps/example-bot` | Shows how an app composes the packages | everything |

The "may depend on" column is enforced in CI for every package with dependency-cruiser (`pnpm boundaries`,
rules in `.dependency-cruiser.cjs`). A feature package that imports discord.js, Drizzle, a Node built-in or
another feature package fails the build. Test files follow their package's rules, and may also import
`@dctk/core/testing`, vitest and Node built-ins; package code outside tests may not import `@dctk/core/testing`
(apps may). No source file may import build output (`dist/`). Specifiers passed to `vi.importActual`, `vi.mock` and
the other vitest loaders are checked against the same rules. The check also fails if any `.ts` file under
`packages/*/src` or `apps/*/src` was not checked, or if `src` holds any other file type except `.json` data.

## Channel lock

`/lock` (needs `modules.moderation.channelControls`) stops everyone below staff posting in a channel: Send Messages,
Send Messages in Threads, Create Public Threads and Create Private Threads. Staff are the roles in
`roles.moderators` plus `roles.lockExempt` (posting only; no moderation commands), and the bot.

In the channel's overwrites, a lock first allows those four for the bot (on its own member overwrite) and for each
staff role, then denies them on @everyone and on every other role or non-staff member overwrite that allows any of
them. A role with no overwrite is covered by the @everyone deny. Other permissions are not changed. A staff
member's own overwrite is not changed, so a deny there still applies.

A lock never flips a deny on a staff role's own overwrite, and allows only what the role holds through its own or
@everyone's server permissions. That leaves two edges while a channel is locked:

- A staff role that holds one of the four server-wide gets an allow for it, **even where the channel denied
  @everyone**: that staff role can post where it could not before the lock.
- A staff member who could post **only through an allow the lock removes** (a member role's overwrite, say), and who
  does not qualify for a staff allow (the staff role's overwrite denies it, or neither the role nor @everyone holds
  it server-wide), cannot post.

A staff role's allow also overrides a deny from another role that member holds.

`/lock` works on channels, not on a thread or forum post: lock the parent channel.

`/unlock` puts those four back on every overwrite the lock changed, exactly as they were, and removes an overwrite
the lock created (unless something else has been set on it since). What they held is saved in the `Store`
(`channelLocks` in `@dctk/db`) before the first write to Discord, so a restart or a partly applied lock can still be
undone, and a failed `/unlock` can be run again. An overwrite that already holds its prior state is not written, so
a change Discord keeps rejecting does not stop the rest being undone; the bot's and staff's allows stay as long as a
deny the lock added cannot be removed. The kill switch is checked before every overwrite write.

A channel that matched its category's permissions before the lock stops doing so while locked, so a category change
made then does not reach it. The bot does not sync it back; if it does not match after `/unlock`, the unlock's
mod-log line says so.

A lock from an earlier release is undone from its lock cases. If an earlier one of them recorded nothing, what is
restored on @everyone may not be the original, and `/lock` and `/unlock` say so; if none recorded anything, `/unlock`
changes nothing and says so. Once unlocked, the `Store` marks those cases as done, so they are not replayed.

These warnings and the category one are also added to the moderator's reply, in case the mod-log post fails.

Run one bot process. Locks and unlocks of a channel are queued in that process; two processes sharing a database
could lose a lock's saved state.

While a channel is locked:

- A role or member **granted an overwrite that allows posting** (a new role included) can post. Run `/lock` again:
  it denies it too and remembers what it held. The state from before the first lock is kept.
- A hand edit of those four on an overwrite the lock changed is undone by `/unlock`.
- An overwrite removed by hand, or with its deleted role, is not recreated by `/unlock`.
- A member who gains a staff role keeps any deny the lock put on their own overwrite until `/unlock`.
- Administrators, the server owner and webhooks are not affected by overwrites.
- Unlocking by hand does not tell the bot: the next `/unlock` still restores the saved state.

The bot needs Manage Roles, and must hold the four permissions itself in the server or the channel's category:
Discord lets a bot allow or deny only what it holds.

## Using it in your own bot

Your app composes the packages with your own config, a Postgres `Store`, and your migrations:

1. Write a config with `defineConfig()` (see `packages/config/src/examples.ts`). Use channel and role IDs by purpose.
2. Combine `@dctk/db`'s schema with any tables of your own and generate one migration folder with drizzle-kit.
3. Implement `Store` on that schema; wire `createGatewayClient`, `createExecutor` and `startReadyz` as in
   `apps/example-bot/src/main.ts`.

`/readyz` answers 200 only when the Gateway session is READY and the database answers, so your deploy
tooling can tell a running process from a working bot.

## Development

Requires the Node version in `.nvmrc` and pnpm through corepack.

```sh
corepack enable
pnpm install
pnpm check      # build, type-check, test, boundaries
```

## Roadmap

1. **Moderation (next):** automod rules, cases, warn/timeout/kick/ban, reports, mod-log, kill switch commands.
2. Account linking and role sync.
3. Applications, playtest sessions, bug reports and feedback.
4. Achievements.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
