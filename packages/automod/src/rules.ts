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

/**
 * When the event happened, from its source timestamp (never later than now), or undefined when it is older than
 * the window: a Gateway replay of old activity must not count as fresh, start a quiet period, or trigger an alert.
 */
function eventTime(source: Date, now: Date, windowMs: number): number | undefined {
  const t = Math.min(source.getTime(), now.getTime());
  // At or before the cutoff is expired, matching the pruning below (entries are kept only while at > now - window).
  return now.getTime() - t >= windowMs ? undefined : t;
}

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
  const windowMs = rule.windowSeconds * 1000;
  const since = now.getTime() - windowMs;
  const recent = state.joins.filter((j) => j.at > since);
  const t = eventTime(event.joinedAt, now, windowMs);
  if (t === undefined || recent.some((j) => j.eventId === event.eventId)) return { state: { ...state, joins: recent }, effects: [] };
  const joins = [...recent, { eventId: event.eventId, at: t }];
  if (joins.length < rule.joins || now.getTime() < state.quietUntil) return { state: { ...state, joins }, effects: [] };

  const reason = `${joins.length} joins within ${rule.windowSeconds}s`;
  const key = `${event.eventId}:automod:${RULE_IDS.joinBurst}`;
  const suggested = rule.slowmodeSeconds > 0 ? rule.slowmodeChannelIds : [];
  // A live slowmode is an automated channel change: it needs its own opt-in (liveSlowmode) and channel controls.
  const channels = rule.liveSlowmode && config.modules.moderation.channelControls ? suggested : [];
  const suggestion =
    suggested.length > 0
      ? `slowmode ${rule.slowmodeSeconds}s suggested in ${channelList(suggested)}; consider /lock`
      : 'consider /slowmode or /lock';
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
  return { state: { joins, quietUntil: now.getTime() + windowMs }, effects };
}

const CHANNELS_NAMED = 5;

/** The first few channels, then a count, so the alert stays well under Discord's message limit. */
function channelList(channels: readonly Snowflake[]): string {
  const named = channels.slice(0, CHANNELS_NAMED).map((c) => `<#${c}>`).join(', ');
  const rest = channels.length - CHANNELS_NAMED;
  return rest > 0 ? `${named} and ${rest} more` : named;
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
  const windowMs = rule.windowSeconds * 1000;
  const nowMs = now.getTime();
  const since = nowMs - windowMs;

  // Drop every member's stale posts and expired quiet periods, so the state stays small.
  const posts = new Map<Snowflake, readonly Post[]>();
  for (const [userId, list] of state.posts) {
    const recent = list.filter((p) => p.at > since);
    if (recent.length > 0) posts.set(userId, recent);
  }
  const quietUntil = new Map([...state.quietUntil].filter(([, until]) => until > nowMs));
  const t = eventTime(event.createdAt, now, windowMs);
  const previous = posts.get(event.authorId) ?? [];
  if (t === undefined || previous.some((p) => p.eventId === event.eventId)) return { state: { posts, quietUntil }, effects: [] };
  const mine = [...previous, { eventId: event.eventId, at: t, channelId: event.channelId }];
  posts.set(event.authorId, mine);

  const channels = new Set(mine.map((p) => p.channelId)).size;
  if (mine.length < rule.messages || channels < rule.distinctChannels || quietUntil.has(event.authorId)) {
    return { state: { posts, quietUntil }, effects: [] };
  }
  quietUntil.set(event.authorId, nowMs + windowMs);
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
  const rule = config.modules.automod.massMention;
  const windowMs = rule.windowSeconds * 1000;
  const nowMs = now.getTime();
  // Expired quiet periods go on every message, so the map stays small.
  const quietUntil = new Map([...state.quietUntil].filter(([, until]) => until > nowMs));
  if (event.authorIsBot || event.mentionCount < rule.mentions || eventTime(event.createdAt, now, windowMs) === undefined || quietUntil.has(event.authorId)) {
    return { state: { quietUntil }, effects: [] };
  }
  quietUntil.set(event.authorId, nowMs + windowMs);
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
