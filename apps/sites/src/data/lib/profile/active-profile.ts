import { queryOptions } from "@tanstack/react-query";

import { readProfile } from "../catalyst/initial-profile";
import { normalizeAddress } from "../catalyst/social/profile";

/** The profile an account has published, as the content server holds it now; null when it has none. Read each time it is asked for: what is published next starts from it. */
export function activeProfileQuery(account: string) {
  return queryOptions({
    queryKey: ["private", normalizeAddress(account), "active-profile"] as const,
    queryFn: ({ signal }) => readProfile(account, signal),
    staleTime: 0,
    // Coming back to the tab would put a wait in place of the question asked over it. It is read again before anything is sent.
    refetchOnWindowFocus: false,
  });
}
