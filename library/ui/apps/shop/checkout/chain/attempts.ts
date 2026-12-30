// The requests this page made that may still run (`@shop/checkout/chain/attempts`), kept in the browser's own storage and
// locks: every tab, and a page loaded again, reads the same.
import { createAttempts, type Seen } from "@shop/checkout/chain/attempts";

import { pageLocalStorage } from "../../../../../web-core/pageStorage";
import { newAttemptId, pageLocks } from "../../../../../web-core/web-lock";

export const { inTurn, settleAttempt, openAttempts, seenNow, resetForTests: resetAttemptsForTests } = createAttempts({
  storage: pageLocalStorage,
  locks: pageLocks,
  newId: newAttemptId,
  outdated: () => pageData.readAgain(),
});

/** How the page reads its data again, and whether it is done. `current` is false from the moment something it shows may be old. */
export type PageData = { readAgain(): void; current(): boolean };
let pageData: PageData = { readAgain() {}, current: () => true };

/** Hands over the page's data (`PageData`). Returns what takes it back. */
export function keepData(data: PageData): () => void {
  const before = pageData;
  pageData = data;
  return () => {
    if (pageData === data) pageData = before;
  };
}

/**
 * What a form goes on with: the same `seen`, or a new one once its data was read again after a request was held back for
 * being old. While that isn't done it stays old, and nothing is sent.
 */
export function seenForForm(seen: Seen | null): Seen {
  if (seen && !seen.old) return seen;
  const current = pageData.current();
  if (!current) pageData.readAgain();
  return seenNow(!current);
}
