import { z } from "zod";

import { countFrom, getJSONWithState, type GetOptions, type PopulationState } from "../client";
import { ApiDataTotalSchema, PlaceRowSchema, WorldRowSchema } from "../generated-schemas/places";
import { reportSchemaDrift } from "../schema-drift";
import { placesApiPath } from "../typed";
import { isEnsRealm, type JumpPlaceRecord } from "./jump";

/** The catalogue lookup behind a place link, safe to run on the server and in the browser. */

const CARD_FIELDS = {
  title: true,
  description: true,
  image: true,
  base_position: true,
  owner: true,
  contact_name: true,
  user_count: true,
  world: true,
  world_name: true,
} as const;
const PlaceRow = PlaceRowSchema.pick(CARD_FIELDS);
const WorldRow = WorldRowSchema.pick(CARD_FIELDS);

/** A row that fails the generated schema is reported as drift and left out, never shown half-parsed. */
function parseRows(kind: "Place" | "World", { body: raw, population }: { body: unknown; population: PopulationState | null }): JumpPlaceRecord[] {
  const schema = kind === "Place" ? PlaceRow : WorldRow;
  const rows: JumpPlaceRecord[] = [];
  for (const row of ApiDataTotalSchema(z.unknown()).parse(raw).data) {
    const parsed = schema.safeParse(row);
    if (parsed.success) rows.push({ ...parsed.data, user_count: countFrom(parsed.data.user_count, population) });
    else reportSchemaDrift(kind, parsed.error.issues);
  }
  return rows;
}
const parsePlaces = (read: { body: unknown; population: PopulationState | null }) => parseRows("Place", read);
const parseWorlds = (read: { body: unknown; population: PopulationState | null }) => parseRows("World", read);

const PLACES = placesApiPath("get", "/api/places");
const WORLDS = placesApiPath("get", "/api/worlds");

/**
 * A World link with a position asks for that World's scene; without one, the World-level record.
 * `/places?names=&positions=` reports the Genesis City parcel's occupancy, so the World's own count
 * from `/worlds` replaces it.
 */
export async function loadJumpPlace(
  target: { lookup: [number, number] | undefined; realm: string | undefined },
  opts: GetOptions = {},
): Promise<JumpPlaceRecord | null> {
  const { lookup, realm } = target;
  const positions = lookup ? lookup.join(",") : undefined;
  if (realm && isEnsRealm(realm)) {
    const names = realm;
    if (!positions) return parseWorlds(await getJSONWithState(WORLDS, { ...opts, query: { names } }))[0] ?? null;
    const [scene] = parsePlaces(await getJSONWithState(PLACES, { ...opts, query: { names, positions } }));
    if (!scene) return null;
    const world = await getJSONWithState(WORLDS, { ...opts, query: { names } })
      .then((raw) => parseWorlds(raw)[0] ?? null)
      .catch(() => null);
    // The World's own count replaces the scene's only when the scene's was a reading too: two answers of different
    // states never mix.
    return world?.user_count != null && scene.user_count !== null ? { ...scene, user_count: world.user_count } : scene;
  }
  return parsePlaces(await getJSONWithState(PLACES, { ...opts, query: { positions } }))[0] ?? null;
}
