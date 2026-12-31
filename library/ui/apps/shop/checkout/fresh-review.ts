// For tests: a confirmation given now, on data read now, as a form gives it (`./useReviewAttempts`).
import { type ReviewAttempt, reviewAttempt, type ReviewToken } from "@shop/model/review";

import { seenNow } from "./chain/attempts";

export function freshReview(): ReviewAttempt;
export function freshReview(live: () => boolean): ReviewToken;
export function freshReview(live?: () => boolean): ReviewToken {
  return live ? { live, seen: seenNow() } : reviewAttempt(seenNow());
}
