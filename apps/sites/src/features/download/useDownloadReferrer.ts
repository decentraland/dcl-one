import { useEffect, useState } from "react";

import { resolveReferrer } from "@/core/lib/referrer";

/**
 * A download's referrer. The first render, on the server and in hydration alike, uses the URL's valid `referrer`
 * (`fromQuery`, from the loader). After hydration, and again whenever the loader's value changes with the query, it
 * is the query's, or the invite kept for this tab, which takes session storage; `ready` from the first such read on.
 */
export function useDownloadReferrer(fromQuery: string | null): { referrer: string | null; ready: boolean } {
  const [state, setState] = useState({ for: fromQuery, referrer: fromQuery, ready: false });
  useEffect(() => setState({ for: fromQuery, referrer: resolveReferrer(), ready: true }), [fromQuery]);
  // A render after the query changed, before the effect read it again, is the new query's first: not ready yet.
  return state.for === fromQuery ? state : { referrer: fromQuery, ready: false };
}
