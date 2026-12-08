import { useLayoutEffect, useMemo, useRef } from "react";

import { reviewAttempt, type ReviewAttempt } from "@shop/model/review";

export type ReviewAttempts = {
  begin(): ReviewAttempt;
  end(): void;
};

/**
 * A screen's review tokens (`@shop/model/review`), revoked on the first change of their review, on `end()`, and when the screen goes.
 */
export function useReviewAttempts(ended = false): ReviewAttempts {
  const current = useRef<ReviewAttempt | null>(null);
  const endedNow = useRef(ended);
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
        const attempt = reviewAttempt();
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
