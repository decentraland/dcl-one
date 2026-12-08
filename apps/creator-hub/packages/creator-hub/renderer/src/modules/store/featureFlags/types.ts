/**
 * Feature flags this app reads, as the flag service names them (`<application>-<flag>`). An unknown
 * flag is off, so a new entry stays dark until turned on.
 */
export enum FeatureFlag {
  ANALYTICS = 'creatorhub-analytics',
  CREATOR_FUND = 'creatorhub-creator-fund',
  CREATOR_FUND_PAYOUT = 'creatorhub-creator-fund-payout',
  AI_PROMPT_SHARING = 'creatorhub-ai-prompt-sharing',
}
