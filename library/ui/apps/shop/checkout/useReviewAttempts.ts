import { useLayoutEffect, useMemo, useRef } from "react";

import { type Seen } from "@shop/checkout/chain/attempts";
import { seenForForm } from "./chain/attempts";
import { signInNow } from "./sign-in-turn";
import { reviewAttempt, type ReviewAttempt } from "@shop/model/review";

export type ReviewAttempts = {
  /** A new token for the confirmation just given, revoking the one before. Already revoked while the review has ended. */
  begin(): ReviewAttempt;
  /** Revokes the current token (a cancel): what it started goes no further. */
  end(): void;
};

/**
 * A screen's review tokens (`@shop/model/review`). Each confirmation begins one, and it is revoked on the first change of the
 * review it was for (`ended`), on `end()`, and when the screen goes. A change undone later doesn't bring it back.
 */
export function useReviewAttempts(ended = false): ReviewAttempts {
  const current = useRef<ReviewAttempt | null>(null);
  const endedNow = useRef(ended);
  // What it knew of earlier requests as it opened: one made since, here or in another tab, makes what it shows old.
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
      begin() {
        current.current?.revoke();
        const attempt = reviewAttempt((seen.current = seenForForm(seen.current)), signInNow());
        if (endedNow.current) attempt.revoke();
        current.current = attempt;
        return attempt;
      },
      end() {
        current.current?.revoke();
        current.current = null;
      },
    }),
    [],
  );
}
