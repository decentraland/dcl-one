import { placeViewerOf, type PlaceViewer } from "@web-core/place-view";

import { getJSON, postJSON, signedGetJSON } from "../client";
import { ApiDataSchema, PlaceRowSchema } from "../generated-schemas/places";
import { placesApiPath } from "../typed";
import type { AuthIdentity } from "../../auth/types";

export function savePlaceFavorite(identity: AuthIdentity, placeId: string, favorites: boolean): Promise<unknown> {
  return postJSON(
    placesApiPath("patch", "/api/places/{entity_id}/favorites", { entity_id: placeId }),
    { favorites },
    { identity, method: "PATCH" },
  );
}

export function savePlaceLike(identity: AuthIdentity, placeId: string, like: boolean | null): Promise<unknown> {
  return postJSON(
    placesApiPath("patch", "/api/places/{entity_id}/likes", { entity_id: placeId }),
    { like },
    { identity, method: "PATCH" },
  );
}

const ViewerEnvelope = ApiDataSchema(PlaceRowSchema.pick({ user_like: true, user_dislike: true, user_favorite: true }));

// As the node tells the two catalogues apart: a place id is a UUID, any other id is a world's.
const PLACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function placeReadPath(placeId: string) {
  return PLACE_ID.test(placeId)
    ? placesApiPath("get", "/api/places/{place_id}", { place_id: placeId })
    : placesApiPath("get", "/api/worlds/{world_id}", { world_id: placeId });
}

const RatingEnvelope = ApiDataSchema(PlaceRowSchema.pick({ like_rate: true }));

export async function loadPlaceRating(placeId: string, signal?: AbortSignal): Promise<number | null> {
  const raw = await getJSON<unknown>(placeReadPath(placeId), { signal });
  return RatingEnvelope.parse(raw).data.like_rate;
}

export async function loadPlaceViewer(
  identity: AuthIdentity,
  placeId: string,
  signal?: AbortSignal,
): Promise<PlaceViewer> {
  const raw = await signedGetJSON<unknown>(placeReadPath(placeId), { identity, signal });
  return placeViewerOf(ViewerEnvelope.parse(raw).data);
}
