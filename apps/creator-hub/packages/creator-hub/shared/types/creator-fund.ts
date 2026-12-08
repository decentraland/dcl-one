export type CycleStatus = 'upcoming' | 'running' | 'closed';

/** A reward cycle. `end_at` is exclusive; `pool_usdc` is `null` until the pool is set. */
export type Cycle = {
  id: number;
  start_at: string;
  end_at: string;
  pool_usdc: number | null;
  /** When the cycle is expected to be paid; `null` until announced. */
  payout_at: string | null;
  /** When its leaderboard was published, after every payment was recorded; `null` while hidden. */
  leaderboard_published_at: string | null;
  status: CycleStatus;
};

export type CreatorFundCycles = { cycles: Cycle[] };

/** `GET /v3/creator-fund/terms`: the current version (404 before any is published); `content` is Markdown. */
export type CreatorFundTerms = {
  version: number;
  title: string;
  published_at: string;
  content: string;
};

export type NewsItem = { id: number; title: string; body: string; published_at: string };

export type CreatorFundNews = { news: NewsItem[] };

export type WalletReason = 'internal' | 'suspended' | 'excluded';

export type Eligibility = { eligible: boolean; reasons: (WalletReason | string)[] };

export type EnrollmentStatus = 'active' | 'suspended';

export type Enrollment = {
  status: EnrollmentStatus;
  enrolled_at: string;
  terms_version: number | null;
  first_name: string;
  last_name: string;
  email: string;
  email_verified_at: string | null;
};

export type EnrollmentRequest = {
  first_name: string;
  last_name: string;
  email: string;
  terms_version: number;
};

export type PlaceReason =
  | 'content_policy'
  | 'excluded'
  | 'not_owner'
  | 'creator_not_eligible'
  | 'terms_outdated';

export type PlaceStatus = 'in_program' | 'eligible' | 'not_eligible' | 'replaced';

/** A place under the Places API's names. A collaborator is always `not_eligible` + `not_owner`. */
export type CreatorFundPlace = {
  id: string;
  title: string | null;
  image: string | null;
  world: boolean;
  world_name: string | null;
  base_position: string;
  positions: string[];
  owner: string | null;
  role: 'owner' | 'collaborator';
  status: PlaceStatus;
  reasons: (PlaceReason | string)[];
  /** What the place was paid for the card's cycle; `null` when nothing is recorded. */
  payout: PlacePayout | null;
};

export type PlacePayout = { amount_usdc: number; tx_url: string; recorded_at: string };

export type MyPlaces = { cycle: Cycle | null; places: CreatorFundPlace[] };

/** One row of a cycle's public leaderboard; `world` is the World's name, `null` in Genesis City. */
export type LeaderboardEntry = {
  rank: number;
  title: string | null;
  image: string | null;
  world: string | null;
  base_position: string;
  amount_usdc: number;
};

export type Leaderboard = {
  cycle_id: number;
  published_at: string | null;
  places: LeaderboardEntry[];
};

/** `GET /v3/creator-fund/banner` (hidden in v0), or `null` for its 204 or 404. */
export type CreatorFundBanner = { markdown: string } | null;

/** Non-2xx body; a 403 carries `reasons` and no `message`; a 429 `too_soon` carries `resend_available_at`. */
export type CreatorFundErrorBody = {
  error: string;
  message?: string;
  reasons?: string[];
  resend_available_at?: string;
};

/** `GET /v3/creator-fund/payout-wallet` (404 when none is set) and the `PUT` response. */
export type PayoutWallet = { address: string; updated_at: string };

export type PayoutWalletRequest = { address: string };

export type EmailVerification = {
  sent_at: string;
  expires_at: string;
  resend_available_at: string;
};

export type EmailVerificationRequest = { code: string };
