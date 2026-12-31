import { keepData, revisionsNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { isRevisionKey, type Revisions } from "@shop/checkout/chain/attempts";
import { type Query, QueryClientContext } from "@tanstack/react-query";
import { useContext, useLayoutEffect } from "react";

/** Data whose read began before this page followed them: from its load at the latest. */
const atLoad: Revisions = typeof window === "undefined" ? null : revisionsNow();

/** What this page itself saw cancelled (`dead-listings`): it is read from nowhere, and still true whatever was requested since. */
const isOwnMark = ({ queryKey: [name] }: Query) => name === "cancelled-listings";

/** The site's own data around the Shop: who is signed in and their notifications. No form of the Shop goes by it. */
const isOfTheSite = ({ queryKey: [first, second, third] }: Query) => (first === "profile" && second === "identity") || (first === "private" && third === "chrome");

const same = (one: Revisions | undefined, other: Revisions) => !!one && !!other && one.size === other.size && [...one].every(([subject, revision]) => other.get(subject) === revision);

/**
 * Reads the Shop's data again when a request found it old, or when another tab made one for something this page may be
 * showing. Each data keeps the requests known as its read began: a form that shows it goes on only as of those.
 */
export function ShopDataAgain() {
  // A frame drawn alone has no data to read.
  const qc = useContext(QueryClientContext);
  useLayoutEffect(() => {
    if (!qc) return;
    const cache = qc.getQueryCache();
    const began = new WeakMap<Query, Revisions>();
    const read = new WeakMap<Query, Revisions>();
    const unfollow = cache.subscribe((event) => {
      if (event.type !== "updated") return;
      const { query, action } = event;
      if (action.type === "fetch") began.set(query, revisionsNow());
      else if (action.type === "success" && !action.manual) read.set(query, began.has(query) ? began.get(query)! : atLoad);
    });
    let asked = false;
    const readAgain = () => {
      if (asked) return;
      asked = true;
      queueMicrotask(() => {
        asked = false;
        // What no page shows is dropped, so that a form opened later can't start from it.
        qc.removeQueries({ type: "inactive", predicate: (query) => !isOwnMark(query) });
        // One that began to be read after the last request goes on: a press repeated meanwhile doesn't begin it again.
        const now = revisionsNow();
        void qc.invalidateQueries({ predicate: (query) => query.state.fetchStatus !== "fetching" || !same(began.get(query), now) });
      });
    };
    const reads = () =>
      cache
        .findAll({ type: "active" })
        .filter((query) => query.state.data !== undefined && !isOfTheSite(query))
        .map((query) => (read.has(query) ? read.get(query)! : atLoad));
    const release = keepData({ readAgain, reads });
    const onStorage = ({ key }: StorageEvent) => {
      if (key !== null && isRevisionKey(key)) readAgain();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      release();
      unfollow();
    };
  }, [qc]);
  return null;
}
