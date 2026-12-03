import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CardActionButton,
  GeneralDislike,
  GeneralDislikeFilled,
  GeneralFavorites,
  GeneralFavoritesFilled,
  GeneralLike,
  GeneralLikeFilled,
  MenusShare,
  type PlaceCardData,
} from "@dcl/one-ui";

import type { PlaceViewer } from "@web-core/place-view";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { placesKeys, PLACES_STALE_MS } from "@/data/lib/catalyst/places/discover";
import { loadPlaceViewer, savePlaceFavorite, savePlaceLike } from "@/data/lib/catalyst/places/interactions";
import { copyToClipboard } from "@/data/lib/creators/clipboard";
import { openSignIn } from "@/features/components/auth/signin-store";

export type ActionNotice = { message: string; error?: boolean };
type Action = "Like" | "Dislike" | "Favorite";
const icons = {
  Like: [GeneralLike, GeneralLikeFilled],
  Dislike: [GeneralDislike, GeneralDislikeFilled],
  Favorite: [GeneralFavorites, GeneralFavoritesFilled],
} as const;

export function PlaceCardActions({
  card,
  identity,
  onNotice,
}: {
  card: PlaceCardData;
  identity: AuthIdentity | null;
  onNotice: (notice: ActionNotice) => void;
}) {
  const client = useQueryClient();
  const viewer = {
    queryKey: placesKeys.viewer(identity?.signer, card.id),
    queryFn: ({ signal }: { signal: AbortSignal }) => {
      if (!identity) throw new Error("Sign in to rate or save this place.");
      return loadPlaceViewer(identity, card.id, signal);
    },
    staleTime: PLACES_STALE_MS,
  };
  const { data } = useQuery({ ...viewer, enabled: false });
  const read = () => {
    if (identity) void client.prefetchQuery(viewer);
  };
  const save = useMutation({
    mutationFn: async (action: Action) => {
      if (!identity) return;
      const previous = await client.fetchQuery(viewer);
      if (action === "Favorite") {
        const favorite = !previous.favorite;
        await savePlaceFavorite(identity, card.id, favorite);
        client.setQueryData<PlaceViewer>(viewer.queryKey, (current) => current && { ...current, favorite });
        void client.invalidateQueries({ queryKey: placesKeys.favourites(identity.signer) });
      } else {
        const desired = action === "Like";
        const liked = previous.liked === desired ? null : desired;
        await savePlaceLike(identity, card.id, liked);
        client.setQueryData<PlaceViewer>(viewer.queryKey, (current) => current && { ...current, liked });
      }
    },
    onError: () => onNotice({ message: "Could not update this place. Try again.", error: true }),
  });
  async function share() {
    const url = new URL(card.href, window.location.origin).href;
    if (navigator.share) {
      try {
        await navigator.share({ title: card.title, url });
        return;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
      }
    }
    const copied = await copyToClipboard(url);
    onNotice(copied ? { message: "Place link copied." } : { message: "Could not share this place.", error: true });
  }
  const pressed = { Like: data?.liked === true, Dislike: data?.liked === false, Favorite: data?.favorite === true };
  return (
    <>
      {(["Like", "Dislike", "Favorite"] as const).map((label) => {
        const Icon = icons[label][pressed[label] ? 1 : 0];
        return (
          <CardActionButton
            key={label}
            aria-label={label}
            aria-pressed={pressed[label]}
            disabled={save.isPending}
            onFocus={read}
            onPointerEnter={read}
            onClick={() => (identity ? save.mutate(label) : openSignIn())}
            icon={<Icon size={24} aria-hidden="true" />}
          />
        );
      })}
      <CardActionButton aria-label="Share" onClick={() => void share()} icon={<MenusShare size={24} aria-hidden="true" />} />
    </>
  );
}
