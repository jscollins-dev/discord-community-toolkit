import type { Effect, EffectOf, MemberJoined, MessageCreated, Snowflake } from '@dctk/core';
import type { AutomodConfig } from './config.js';

/**
 * Automod rules are pure reducers over explicit in-memory state: (state, event, config, now) => { state, effects }.
 * They read metadata only (who, where, when, how many mentions), never message text. Their output is an alert:
 * a case of type automod-alert with a suggestion, posted to the mod-log. They never time out, kick, ban or delete.
 * The app keeps the state in memory; losing it on restart only resets the windows.
 */
export interface RuleResult<S> {
  readonly state: S;
  readonly effects: readonly Effect[];
}

export const RULE_IDS = { joinBurst: 'join-burst', rapidPosting: 'rapid-posting', massMention: 'mass-mention' } as const;
export const DEFAULT_MASS_MENTION_WINDOW_SECONDS = 60;

const quietUser = (id: Snowflake) => `<@${id}> (\`${id}\`)`;

function alert(input: {
  key: string;
  guildId: Snowflake;
  modLog: Snowflake;
  ruleId: string;
  reason: string;
  suggestion: string;
  targetUserId: Snowflake | null;
  channelId: Snowflake | null;
  metadata: Readonly<Record<string, number | string>>;
  subject: string;
}): EffectOf<'recordCase'> {
  return {
    kind: 'recordCase',
    idempotencyKey: input.key,
    reason: input.reason,
    case: {
      guildId: input.guildId,
      type: 'automod-alert',
      targetUserId: input.targetUserId,
      actorId: null,
      ruleId: input.ruleId,
      channelId: input.channelId,
      messageLink: null,
      expiresAt: null,
      metadata: { ...input.metadata, suggestion: input.suggestion },
    },
    modLog: {
      channelId: input.modLog,
      summary: `Automod alert (${input.ruleId}) · ${input.subject} · ${input.reason} · Suggestion: ${input.suggestion}`,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Join burst: many joins in a short window, per guild.

export interface JoinBurstState {
  /** Recent joins, oldest first. eventId dedupes a replayed Gateway event. */
  readonly joins: readonly { readonly eventId: string; readonly at: number }[];
  /** No new alert until this time (ms). */
  readonly quietUntil: number;
}

export const initialJoinBurstState: JoinBurstState = { joins: [], quietUntil: 0 };

export function joinBurst(state: JoinBurstState, event: MemberJoined, config: AutomodConfig, now: Date): RuleResult<JoinBurstState> {
  const rule = config.modules.automod.joinBurst;
  const t = now.getTime();
  const windowMs = rule.windowSeconds * 1000;
  if (state.joins.some((j) => j.eventId === event.eventId)) return { state, effects: [] };
  const joins = [...state.joins.filter((j) => j.at > t - windowMs), { eventId: event.eventId, at: t }];
  if (joins.length < rule.joins || t < state.quietUntil) return { state: { ...state, joins }, effects: [] };

  const reason = `${joins.length} joins within ${rule.windowSeconds}s`;
  const key = `${event.eventId}:automod:${RULE_IDS.joinBurst}`;
  const channels = rule.slowmodeSeconds > 0 ? (rule.slowmodeChannelIds ?? []) : [];
  const suggestion = channels.length > 0 ? `slowmode ${rule.slowmodeSeconds}s applied; consider /lock` : 'consider /slowmode or /lock';
  const effects: Effect[] = [
    alert({
      key: `${key}:case`,
      guildId: event.guildId,
      modLog: config.channels.modLog,
      ruleId: RULE_IDS.joinBurst,
      reason,
      suggestion,
      targetUserId: null,
      channelId: null,
      metadata: { joins: joins.length, windowSeconds: rule.windowSeconds },
      subject: 'server joins',
    }),
    // External, so dry-run and pause-automation apply to it like any automated action.
    ...channels.map(
      (channelId): Effect => ({
        kind: 'setSlowmode',
        idempotencyKey: `${key}:slowmode:${channelId}`,
        reason: `Automod: ${reason}`,
        guildId: event.guildId,
        channelId,
        seconds: rule.slowmodeSeconds,
      }),
    ),
  ];
  return { state: { joins, quietUntil: t + windowMs }, effects };
}

// ---------------------------------------------------------------------------------------------------------------
// Rapid posting: one member posting many messages across several channels in a short window.

interface Post {
  readonly eventId: string;
  readonly at: number;
  readonly channelId: Snowflake;
}

export interface RapidPostingState {
  readonly posts: ReadonlyMap<Snowflake, readonly Post[]>;
  readonly quietUntil: ReadonlyMap<Snowflake, number>;
}

export const initialRapidPostingState: RapidPostingState = { posts: new Map(), quietUntil: new Map() };

export function rapidPosting(state: RapidPostingState, event: MessageCreated, config: AutomodConfig, now: Date): RuleResult<RapidPostingState> {
  if (event.authorIsBot) return { state, effects: [] };
  const rule = config.modules.automod.rapidPosting;
  const t = now.getTime();
  const since = t - rule.windowSeconds * 1000;
  const previous = state.posts.get(event.authorId) ?? [];
  if (previous.some((p) => p.eventId === event.eventId)) return { state, effects: [] };

  // Drop every member's stale posts and expired quiet periods, so the state stays small.
  const posts = new Map<Snowflake, readonly Post[]>();
  for (const [userId, list] of state.posts) {
    const recent = list.filter((p) => p.at > since);
    if (recent.length > 0) posts.set(userId, recent);
  }
  const quietUntil = new Map([...state.quietUntil].filter(([, until]) => until > t));
  const mine = [...(posts.get(event.authorId) ?? []), { eventId: event.eventId, at: t, channelId: event.channelId }];
  posts.set(event.authorId, mine);

  const channels = new Set(mine.map((p) => p.channelId)).size;
  if (mine.length < rule.messages || channels < rule.distinctChannels || quietUntil.has(event.authorId)) {
    return { state: { posts, quietUntil }, effects: [] };
  }
  quietUntil.set(event.authorId, t + rule.windowSeconds * 1000);
  const reason = `${mine.length} messages in ${channels} channels within ${rule.windowSeconds}s`;
  return {
    state: { posts, quietUntil },
    effects: [
      alert({
        key: `${event.eventId}:automod:${RULE_IDS.rapidPosting}:case`,
        guildId: event.guildId,
        modLog: config.channels.modLog,
        ruleId: RULE_IDS.rapidPosting,
        reason,
        suggestion: 'consider /timeout',
        targetUserId: event.authorId,
        channelId: event.channelId,
        metadata: { messages: mine.length, channels, windowSeconds: rule.windowSeconds },
        subject: quietUser(event.authorId),
      }),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Mass mention: from the event's mention count only; the message text is never read.

export interface MassMentionState {
  readonly quietUntil: ReadonlyMap<Snowflake, number>;
}

export const initialMassMentionState: MassMentionState = { quietUntil: new Map() };

export function massMention(state: MassMentionState, event: MessageCreated, config: AutomodConfig, now: Date): RuleResult<MassMentionState> {
  if (event.authorIsBot) return { state, effects: [] };
  const rule = config.modules.automod.massMention;
  const t = now.getTime();
  if (event.mentionCount < rule.mentions) return { state, effects: [] };
  const quietUntil = new Map([...state.quietUntil].filter(([, until]) => until > t));
  if (quietUntil.has(event.authorId)) return { state: { quietUntil }, effects: [] };
  const windowSeconds = rule.windowSeconds ?? DEFAULT_MASS_MENTION_WINDOW_SECONDS;
  quietUntil.set(event.authorId, t + windowSeconds * 1000);
  const reason = `${event.mentionCount} mentions in one message`;
  return {
    state: { quietUntil },
    effects: [
      alert({
        key: `${event.eventId}:automod:${RULE_IDS.massMention}:case`,
        guildId: event.guildId,
        modLog: config.channels.modLog,
        ruleId: RULE_IDS.massMention,
        reason,
        suggestion: 'consider /timeout',
        targetUserId: event.authorId,
        channelId: event.channelId,
        metadata: { mentions: event.mentionCount, threshold: rule.mentions },
        subject: quietUser(event.authorId),
      }),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// All three together.

export interface AutomodState {
  readonly joinBurst: JoinBurstState;
  readonly rapidPosting: RapidPostingState;
  readonly massMention: MassMentionState;
}

export const initialAutomodState: AutomodState = {
  joinBurst: initialJoinBurstState,
  rapidPosting: initialRapidPostingState,
  massMention: initialMassMentionState,
};

/**
 * Runs every Phase 1 rule on one event. Execute the effects with origin 'automated', so pause-automation and
 * full-stop apply to them.
 */
export function runAutomod(state: AutomodState, event: MessageCreated | MemberJoined, config: AutomodConfig, now: Date): RuleResult<AutomodState> {
  if (event.kind === 'member.joined') {
    const result = joinBurst(state.joinBurst, event, config, now);
    return { state: { ...state, joinBurst: result.state }, effects: result.effects };
  }
  const posting = rapidPosting(state.rapidPosting, event, config, now);
  const mentions = massMention(state.massMention, event, config, now);
  return {
    state: { ...state, rapidPosting: posting.state, massMention: mentions.state },
    effects: [...posting.effects, ...mentions.effects],
  };
}
