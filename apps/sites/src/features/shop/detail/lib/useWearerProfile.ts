// The profile a preview dresses: one cache entry per wearer, shared by the item page and the cart's fitting room. Every reader hits that entry.

import { fetchProfile } from "@web-core/catalyst/profile";
import { useShopQuery } from "@dcl/one-ui";

export type WearerProfile = Awaited<ReturnType<typeof fetchProfile>>;

export function useWearerProfile(wearer: string | null, enabled = true) {
  return useShopQuery(wearer && enabled ? ["wearer-profile", wearer] : null, (signal) => fetchProfile(wearer!, { signal }), { staleMs: 5 * 60_000 });
}
