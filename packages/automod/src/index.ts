export type { AutomodConfig } from './config.js';
export {
  joinBurst,
  rapidPosting,
  massMention,
  runAutomod,
  initialAutomodState,
  initialJoinBurstState,
  initialRapidPostingState,
  initialMassMentionState,
  RULE_IDS,
  type RuleResult,
  type AutomodState,
  type JoinBurstState,
  type RapidPostingState,
  type MassMentionState,
} from './rules.js';
export * as fixtures from './fixtures.js';
