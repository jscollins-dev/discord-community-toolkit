# Privacy and data retention

Notes for anyone running a bot built on this toolkit. You are the operator of your bot and responsible for
your own privacy policy; this file describes what the toolkit stores so you can write it accurately.

## Stored

| Data | Why | Suggested retention |
|---|---|---|
| Moderation cases: guild, target user ID, moderator ID, action, reason, time | Accountability and appeals | As long as your community's moderation policy says; delete on a valid deletion request unless you must keep it |
| Applied-effect keys: an opaque key, the effect kind, time | Stops a replayed event from acting twice | 30 days is enough |
| Kill-switch state: guild, state, who changed it, when | Audit of emergency actions | Latest state only |
| Member reports (Phase 1): reporter ID, reported user ID, message link, reporter's own words | Moderator queue | Until resolved, then as cases above |

## Not stored

- **Message text.** With Message Content enabled, automod reads a message in memory and keeps nothing.
  Reports keep a link to the message, not a copy of it.
- **Chat history**, member lists, presence or voice activity.

## Logs

Log what the bot did (effect kind, IDs, outcome), not what members said. Scrub tokens and secrets from logs.

## Deletion requests

Cases and reports are keyed by Discord user ID, so a deletion request can be found and handled by ID.
