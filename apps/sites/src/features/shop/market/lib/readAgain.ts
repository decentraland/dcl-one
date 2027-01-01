// When an open page reads again what somebody else may have changed: its person comes back to the tab, or the bell gets a new
// notice of a sale or of something received. Neither adds a timer: the bell already reads its own list.
import { focusManager, hashKey, QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useReducer, useRef } from "react";

import { sameAddress } from "@shop/model/address";
import { isMyLand } from "@shop/land/my-land";
import { rereadShopQueries, type Reread } from "@shop/discovery/queryCache";
import type { Notification } from "@web-core/notifications/notificationsView";
import { chromeKeys } from "@/data/lib/chrome";

/** The notices that say a token changed hands. */
const MOVED = new Set(["item_sold", "bid_accepted", "transfer_received", "land_transfer_received"]);
/** Coming back to a tab also brings the notices that came meanwhile: what was read this recently isn't read again for them. */
const RECENT_MS = 5_000;

/** Runs `onNotice` when the bell's list of `account` gets a new notice of a token that changed hands. */
function useMovedNotice(account: string | null, onNotice: () => void): void {
  const client = useContext(QueryClientContext);
  const latest = useRef(onNotice);
  latest.current = onNotice;
  useEffect(() => {
    if (!client || !account) return;
    const key = chromeKeys.notifications(account);
    const hash = hashKey(key);
    const idsNow = () => client.getQueryData<Notification[]>(key)?.map(({ id }) => id);
    // The first list the bell reads is what the page was opened after.
    let known = idsNow();
    return client.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" || query.queryHash !== hash) return;
      const rows = client.getQueryData<Notification[]>(key);
      if (!rows) return;
      const before = known && new Set(known);
      known = rows.map(({ id }) => id);
      if (before && rows.some((row) => !before.has(row.id) && MOVED.has(row.type))) latest.current();
    });
  }, [client, account]);
}

/**
 * Has the page read `reads` again, all at once and with what it shows still on screen: one that can't be read leaves it as it
 * was. While `held`, a dialog that would go with what it was opened on, it waits for that dialog to close.
 */
export function useReadAgain(account: string | null, reads: readonly Reread[], held: boolean, shown: () => void): void {
  const at = useRef(0);
  const owed = useRef(false);
  const latest = useRef({ reads, held, shown });
  latest.current = { reads, held, shown };
  const ask = useRef(() => {
    if (latest.current.held) return void (owed.current = true);
    owed.current = false;
    if (Date.now() - at.current < RECENT_MS) return;
    at.current = Date.now();
    void rereadShopQueries(() => new AbortController(), latest.current.reads).then((read) => {
      if (read) return latest.current.shown();
      // Nothing was read: whatever asks next isn't too soon.
      at.current = 0;
    });
  }).current;
  useEffect(() => {
    at.current = Date.now();
    return focusManager.subscribe((focused) => focused && ask());
  }, [ask]);
  useEffect(() => {
    if (!held && owed.current) ask();
  }, [held, ask]);
  useMovedNotice(account, ask);
}

/** Draws again with what `useReadAgain` read. */
export const useRedraw = (): (() => void) => useReducer((n: number) => n + 1, 0)[1];

/** Has the lists of what `account` owns read again on such a notice. The query library already does when the person comes back. */
export function useListsReadAgain(account: string): void {
  const client = useContext(QueryClientContext);
  useMovedNotice(account, () => {
    void client?.invalidateQueries(
      {
        predicate: ({ queryKey, state }) =>
          Date.now() - state.dataUpdatedAt >= RECENT_MS &&
          ((queryKey[0] === "my-assets" && sameAddress(String(queryKey[1]), account)) || (isMyLand({ queryKey }) && sameAddress(String(queryKey[1]), account))),
      },
      // One already on its way says it.
      { cancelRefetch: false },
    );
  });
}
