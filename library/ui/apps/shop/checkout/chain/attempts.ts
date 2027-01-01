// The requests this page made that may still run (`@shop/checkout/chain/attempts`), kept in the browser's own storage and
// locks: every tab, and a page loaded again, reads the same.
import { createAttempts, type Revisions, type Seen } from "@shop/checkout/chain/attempts";

import { pageLocalStorage } from "../../../../../web-core/pageStorage";
import { newAttemptId, pageLocks } from "../../../../../web-core/web-lock";

export const { inTurn, whileFree, settleAttempt, openAttempts, openGrants, openBatch, checkOpen, revisionNow, revisionsNow, seenNow, resetForTests: resetAttemptsForTests } = createAttempts({
  storage: pageLocalStorage,
  locks: pageLocks,
  newId: newAttemptId,
  outdated: () => pageData.readAgain(),
});

/** How the page reads its data again. `reads`: `revisionsNow` as the read of each data on screen began. */
export type PageData = { readAgain(): void; reads(): readonly Revisions[] };
let pageData: PageData = { readAgain() {}, reads: () => [] };

/** Hands over the page's data (`PageData`). Returns what takes it back. */
export function keepData(data: PageData): () => void {
  const before = pageData;
  pageData = data;
  return () => {
    if (pageData === data) pageData = before;
  };
}

/**
 * What a form goes on with: `seen`, or what the data on screen says as it opens. For what that shows old data of, nothing is
 * sent until a read that began after the change is in.
 */
export function seenForForm(seen: Seen | null): Seen {
  const reads = pageData.reads();
  if (seen?.old) seen.refresh(reads);
  const now = seen ?? seenNow(reads);
  if (now.old) pageData.readAgain();
  return now;
}
