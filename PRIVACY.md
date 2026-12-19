# Privacy and data retention

Notes for anyone running a bot built on this toolkit. You are the operator of your bot and responsible for
your own privacy policy; this file describes what the toolkit stores so you can write it accurately.

## Stored

| Data | Why | Suggested retention |
|---|---|---|
| Moderation cases: guild, case type, target user ID, moderator ID or automod rule, reason, channel ID, a supplied message link, timeout expiry, status, small metadata (such as whether a DM was delivered), time | Accountability and appeals | As long as your community's moderation policy says; delete on a valid deletion request unless you must keep it |
| Applied-effect keys: the key, the effect kind, its outcome (for records, the store's result), time. Keys are built from Discord IDs and are not opaque: recognition keys hold the guild ID, user ID and boost start time in plaintext (`recognition:boost:<guild>:<user>:<start ms>:start`, `:thanks`, `:end:<end ms>`, `:reopen:<end ms>`), and automod's join keys hold the guild ID, user ID and join time. In dry-run, a previewed action's key is the same key with `dry-run:` in front | Stops a replayed event from acting twice | 30 days is enough |
| Kill-switch state: guild, state, who changed it, when | Audit of emergency actions | Latest state only |
| Case notes: moderator ID and the moderator's own words | Context for a case | As cases above |
| Member reports: reporter ID, reported user ID, message link, reporter's own words, queue status, who claimed it, the resolution reason | Moderator queue, report cooldowns and duplicate collapse | Until resolved, then as cases above |
| Report intake decisions: guild, report (interaction) ID, the result (created, folded, cooldown, muted), time | Stops one report being filed twice | As reports above |
| Report intake mutes: guild, user ID, the moderator's reason, who set it, when | Stops report abuse | While the mute applies |
| Channel locks: guild, channel ID, and for each permission overwrite a lock changed, its role or member ID and four permission states, time | Unlocking a channel exactly as it was | Deleted by the unlock. Member IDs appear only for members with their own channel overwrite |
| Boost periods (recognition, when enabled): guild, user ID, when a server boost started (Discord's premium_since) and ended | Thanking new boosters once, and recognizing boosters later | While the member is in the server; delete on a valid deletion request |

## Not stored

- **Message text.** With Message Content enabled, automod reads a message in memory and keeps nothing.
  Reports keep a link to the message, not a copy of it.
- **Chat history**, member lists, presence or voice activity.

## Logs

Log what the bot did (effect kind, IDs, outcome), not what members said. Scrub tokens and secrets from logs.

## Deletion requests

Cases, reports and boost periods are keyed by Discord user ID, so a deletion request can be found and handled by ID.
Delete the matching applied-effect keys too: they contain the user ID in plaintext. For a member's boosts, those are
the keys starting `recognition:boost:<guild>:<user>:` or `dry-run:recognition:boost:<guild>:<user>:` (a dry-run
thank-you preview); for automod joins, keys starting `member.joined:<guild>:<user>:` or
`dry-run:member.joined:<guild>:<user>:` (a dry-run alert or action preview).
