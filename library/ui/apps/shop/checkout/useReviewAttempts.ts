import { useLayoutEffect, useMemo, useRef } from "react";

import { type Exit, type Seen } from "@shop/checkout/chain/attempts";
import { seenForForm } from "./chain/attempts";
import { signInNow } from "./sign-in-turn";
import { reviewAttempt, type ReviewAttempt, type ReviewToken } from "@shop/model/review";

export type ReviewAttempts = {
  /** A new token for the confirmation just given, revoking the one before. Already revoked while the review has ended.
   * `exit`: what was confirmed is trying it once more, after its warning, and only under the sign-in that was warned. */
  begin(exit?: Exit): ReviewAttempt;
  /** Revokes the current token (a cancel): what it started goes no further. */
  end(): void;
};

/** `review` for the one request its owner chose to try again (`Exit`), under the sign-in that was warned: nothing else of it is let through. */
export const tryingAgain = (review: ReviewToken, exit: Exit | undefined): ReviewToken =>
  exit ? { seen: review.seen, signIn: review.signIn, exit, live: () => review.live() && (exit.signIn === undefined || exit.signIn === signInNow()) } : review;

/**
 * A screen's review tokens (`@shop/model/review`). Each confirmation begins one, and it is revoked on the first change of the
 * review it was for (`ended`), on `end()`, and when the screen goes. A change undone later doesn't bring it back.
 */
export function useReviewAttempts(ended = false): ReviewAttempts {
  const current = useRef<ReviewAttempt | null>(null);
  const endedNow = useRef(ended);
  // What the data it shows knew of earlier requests: one made since, here or in another tab, makes it old.
  const seen = useRef<Seen | null>(null);
  useLayoutEffect(() => {
    seen.current ??= seenForForm(null);
  }, []);
  // Set as the page commits, so an action whose wallet answers at once already reads it.
  useLayoutEffect(() => {
    endedNow.current = ended;
    if (ended) current.current?.revoke();
  }, [ended]);
  useLayoutEffect(
    () => () => {
      current.current?.revoke();
    },
    [],
  );
  return useMemo(
    () => ({
      begin(exit) {
        current.current?.revoke();
        const signIn = signInNow();
        const attempt = reviewAttempt((seen.current = seenForForm(seen.current)), signIn, exit);
        if (endedNow.current) attempt.revoke();
        current.current = attempt;
        // What was warned of was for this sign-in: with another one it goes no further, also once the first is back.
        return exit ? { ...attempt, live: () => attempt.live() && signInNow() === signIn } : attempt;
      },
      end() {
        current.current?.revoke();
        current.current = null;
      },
    }),
    [],
  );
}
