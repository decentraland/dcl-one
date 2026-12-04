import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlaceViewer } from "@web-core/place-view";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { placesKeys, PLACES_STALE_MS } from "@/data/lib/catalyst/places/discover";
import { loadPlaceViewer, savePlaceFavorite, savePlaceLike } from "@/data/lib/catalyst/places/interactions";
import { profileKeys } from "@/data/lib/profile/queries";

export function usePlaceViewer(identity: AuthIdentity | null, id: string | undefined, reached = true) {
  const client = useQueryClient();
  const key = placesKeys.viewer(identity?.signer, id ?? "");
  const query = useQuery({
    queryKey: key,
    queryFn: identity && id ? ({ signal }) => loadPlaceViewer(identity, id, signal) : skipToken,
    enabled: Boolean(identity && id && reached),
    staleTime: PLACES_STALE_MS,
  });
  async function write(change: { liked: boolean | null } | { favorite: boolean }) {
    if (!identity || !id) throw new Error("Sign in to update this place.");
    const account = identity.signer;
    if ("liked" in change) {
      await savePlaceLike(identity, id, change.liked);
      // The catalogue computes the public approval rate from qualifying votes.
      for (const queryKey of [placesKeys.browseFeed, placesKeys.live(), placesKeys.mine(account)]) {
        void client.invalidateQueries({ queryKey });
      }
    } else {
      await savePlaceFavorite(identity, id, change.favorite);
      void client.invalidateQueries({ queryKey: profileKeys.myFavoritePlaces(account) });
    }
    // A detail-page action can finish while a stale viewer read is still in flight.
    await client.cancelQueries({ queryKey: key, exact: true });
    const known = client.getQueryData<PlaceViewer>(key);
    if (known) client.setQueryData(key, { ...known, ...change });
    else void client.invalidateQueries({ queryKey: key, exact: true });
    void client.invalidateQueries({ queryKey: placesKeys.favourites(account) });
  }
  return { query, write };
}
