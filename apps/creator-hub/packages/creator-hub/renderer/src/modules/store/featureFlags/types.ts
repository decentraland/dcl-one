/**
 * Feature flags this app reads, as the flag service names them
 * (`<application>-<flag>`). A flag the service does not know is off, so a new
 * entry here is dark until someone turns it on.
 */
export enum FeatureFlag {
  /** The Analytics section. Off until the analytics API is deployed. */
  ANALYTICS = 'creatorhub-analytics',
  /** The Creator Fund (EARN) section. Created in the flag service only at launch. */
  CREATOR_FUND = 'creatorhub-creator-fund',
  /** The Creator Fund Payouts tab. Off until the payouts backend ships. */
  CREATOR_FUND_PAYOUT = 'creatorhub-creator-fund-payout',
  /**
   * Opt-in sharing of AI assistant conversations: the consent card, the Settings section and
   * the uploader. Off means nothing is asked, recorded or sent.
   */
  AI_PROMPT_SHARING = 'creatorhub-ai-prompt-sharing',
}
