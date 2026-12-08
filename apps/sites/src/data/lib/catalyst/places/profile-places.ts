import type { AuthIdentity } from "../../auth/types";
import type { GetOptions } from "../client";
import type { Place } from "../schema";
import { fetchDestinations } from "./destinations";

export type ProfilePlace = {
  id: string;
  title: string;
  image?: string;
  owner?: string;
  world: boolean;
  basePosition: string;
  worldName?: string;
};

function httpImage(value: string | null): string | undefined {
  const url = value?.trim() ?? "";
  return /^https?:\/\//i.test(url) ? url : undefined;
}

function toProfilePlace(place: Place): ProfilePlace {
  return {
    id: place.id,
    title: place.title?.trim() ?? "",
    image: httpImage(place.image),
    owner: place.owner?.trim().toLowerCase() || undefined,
    world: place.world,
    basePosition: place.base_position,
    worldName: place.world_name ?? undefined,
  };
}

export async function fetchProfilePlaces(
  address: string,
  params: { limit?: number } = {},
  opts: GetOptions = {},
): Promise<ProfilePlacePage> {
  const page = await fetchDestinations(
    { owner: address.trim().toLowerCase(), limit: params.limit ?? 100 },
    opts,
  );
  return { places: page.data.map(toProfilePlace), total: page.total };
}

export async function fetchFavoritePlaces(
  identity: AuthIdentity,
  params: { limit?: number } = {},
  opts: Pick<GetOptions, "signal" | "base"> = {},
): Promise<ProfilePlacePage> {
  const page = await fetchDestinations(
    { only_favorites: true, limit: params.limit ?? 100 },
    { ...opts, identity },
  );
  return { places: page.data.map(toProfilePlace), total: page.total };
}

export type ProfilePlacePage = { places: ProfilePlace[]; total: number };

export function placeLocation(place: ProfilePlace): string | undefined {
  if (place.world) return place.worldName || undefined;
  return place.basePosition || undefined;
}
