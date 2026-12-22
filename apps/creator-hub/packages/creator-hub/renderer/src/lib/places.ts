import type { WorldScene } from './worlds';
import { WorldRoleType } from './worlds';
import type { Land, LandDeployment } from './land';
import { RoleType, coordsToId, ownedCoords, parseCoords } from './land';
import type { MetricLocation } from './metricsApi';

/**
 * The account's part in a place. A LAND's lessor has rented it out and a tenant rents it; a
 * streamer may only stream into a World's scenes; an admin was made one of the scene's admins and
 * has no part in its World or LAND.
 */
export type PlaceRole =
  | 'owner'
  | 'lessor'
  | 'tenant'
  | 'land_manager'
  | 'collaborator'
  | 'streamer'
  | 'admin';

/** Whether the account may take a place's scene down: who can publish there, but no World collaborator. */
export const canUnpublish = (place: Pick<Place, 'role'>) =>
  place.role === 'owner' || place.role === 'tenant' || place.role === 'land_manager';

/**
 * One deployed scene: a world scene or a Genesis City scene. Every section of the Places pages
 * hangs off one of these.
 */
export type Place = {
  /**
   * Our own key: `world:<name>@x,y` or `land:x,y`. It never changes for a place and is what the
   * pins are saved under, so it is the fallback route when the place id is not known.
   */
  key: string;
  /** The place id of the places catalogue, which the Creator Fund and admin grants use. */
  placeId: string | null;
  kind: 'world' | 'land';
  name: string;
  /** The world's name; `null` in Genesis City. */
  world: string | null;
  base: { x: number; y: number };
  parcels: string[];
  /** The LAND (parcel or estate id) the scene stands on, in Genesis City. */
  landId: string | null;
  role: PlaceRole;
  /** The active deployment: what scene-management requests sign as `sceneId`. */
  entityId: string;
  description: string;
  thumbnail: string;
  /** Epoch milliseconds of the active deployment. */
  publishedAt: number | null;
  publishedBy: string | null;
  /** The scene sets `authoritativeMultiplayer`, so it has a Multiplayer Server. */
  multiplayer: boolean;
};

const ID_SEPARATOR = '@';

export function placeKey({ world, x, y }: MetricLocation): string {
  const coords = coordsToId(x, y);
  return world ? `world:${world}${ID_SEPARATOR}${coords}` : `land:${coords}`;
}

export function parsePlaceKey(key: string): MetricLocation | null {
  const [kind, rest] = key.split(':', 2);
  if (!rest || (kind !== 'world' && kind !== 'land')) return null;
  const [name, coords] = kind === 'world' ? rest.split(ID_SEPARATOR) : [undefined, rest];
  const parsed = parseCoords(coords ?? '');
  if (!parsed) return null;
  return name ? { world: name, ...parsed } : parsed;
}

export const placeLocation = (place: Pick<Place, 'world' | 'base'>): MetricLocation =>
  place.world ? { world: place.world, ...place.base } : { ...place.base };

/** Where the Places pages show a place: by its place id when known, else by its key. */
export const placePath = (place: Pick<Place, 'key' | 'placeId'>, section?: string) =>
  `/places/${encodeURIComponent(place.placeId ?? place.key)}${section ? `/${section}` : ''}`;

type SceneMetadata = {
  scene?: { base?: string; parcels?: string[] };
  display?: { title?: string; description?: string; navmapThumbnail?: string };
  authoritativeMultiplayer?: unknown;
};

function baseOf(metadata: SceneMetadata | undefined, parcels: string[]) {
  const base = metadata?.scene?.base && parseCoords(metadata.scene.base);
  if (base) return base;
  return (
    parcels
      .map(parseCoords)
      .filter(coords => coords !== null)
      .sort((a, b) => a.x - b.x || a.y - b.y)[0] ?? null
  );
}

function thumbnailOf(
  metadata: SceneMetadata | undefined,
  content: { file: string; hash: string }[] | undefined,
  contentUrl: (hash: string) => string,
): string {
  const file = metadata?.display?.navmapThumbnail;
  const hash = file && content?.find(item => item.file === file)?.hash;
  return hash ? contentUrl(hash) : '';
}

export type WorldWithScenes = {
  name: string;
  owner: string | undefined;
  role: WorldRoleType | RoleType;
  /** The wallet may only stream into this World's scenes. */
  streamOnly?: boolean;
  scenes: WorldScene[];
};

/** The scenes of the wallet's worlds, one place each, ordered by base parcel within a world. */
export function worldPlaces(
  worlds: WorldWithScenes[],
  contentUrl: (hash: string) => string,
): Place[] {
  return worlds.flatMap(world => {
    const scenes = world.scenes
      .map(scene => {
        const metadata = scene.entity?.metadata as SceneMetadata | undefined;
        const parcels = scene.parcels ?? metadata?.scene?.parcels ?? [];
        return { scene, metadata, parcels, base: baseOf(metadata, parcels) };
      })
      .filter(item => item.base !== null)
      .sort((a, b) => a.base!.x - b.base!.x || a.base!.y - b.base!.y);

    return scenes.map(({ scene, metadata, parcels, base }): Place => {
      const location = { world: world.name, ...base! };
      return {
        key: placeKey(location),
        placeId: null,
        kind: 'world',
        name: metadata?.display?.title || world.name,
        world: world.name,
        base: base!,
        parcels,
        landId: null,
        role: world.streamOnly
          ? 'streamer'
          : world.role === WorldRoleType.OWNER
            ? 'owner'
            : 'collaborator',
        entityId: scene.entityId,
        description: metadata?.display?.description ?? '',
        thumbnail: thumbnailOf(metadata, scene.entity?.content, contentUrl),
        publishedAt: scene.createdAt ? new Date(scene.createdAt).getTime() : null,
        publishedBy: scene.deployer || null,
        multiplayer: metadata?.authoritativeMultiplayer === true,
      };
    });
  });
}

/**
 * Whether the account has a deployment grant on the place, which the Multiplayer Server's storage
 * and logs ask for: a streamer and a scene admin have none.
 */
export const canUseServer = (place: Pick<Place, 'role'>) =>
  place.role !== 'streamer' && place.role !== 'admin';

const LAND_ROLES: Partial<Record<RoleType, PlaceRole>> = {
  [RoleType.OWNER]: 'owner',
  [RoleType.LESSOR]: 'lessor',
  [RoleType.TENANT]: 'tenant',
};
const landRole = (role: RoleType): PlaceRole => LAND_ROLES[role] ?? 'land_manager';

function landPlace(
  deployment: LandDeployment,
  landId: string | null,
  role: PlaceRole,
  contentUrl: (hash: string) => string,
): Place | null {
  const metadata = deployment.metadata as SceneMetadata;
  const base = baseOf(metadata, deployment.pointers);
  if (!base) return null;
  return {
    key: placeKey(base),
    placeId: null,
    kind: 'land',
    name: metadata.display?.title || coordsToId(base.x, base.y),
    world: null,
    base,
    parcels: deployment.pointers,
    landId,
    role,
    entityId: deployment.id,
    description: metadata.display?.description ?? '',
    thumbnail: thumbnailOf(metadata, deployment.content, contentUrl),
    publishedAt: deployment.timestamp ?? null,
    publishedBy: null,
    multiplayer: metadata.authoritativeMultiplayer === true,
  };
}

/** The Genesis City scenes on the wallet's LAND, one place each. */
export function landPlaces(
  lands: Land[],
  deployments: Record<string, LandDeployment[]>,
  contentUrl: (hash: string) => string,
): Place[] {
  const seen = new Set<string>();
  return lands.flatMap(land =>
    (deployments[land.id] ?? []).flatMap((deployment): Place[] => {
      if (seen.has(deployment.id)) return [];
      seen.add(deployment.id);
      const place = landPlace(deployment, land.id, landRole(land.role), contentUrl);
      return place ? [place] : [];
    }),
  );
}

/** A grant of the gatekeeper's `GET /scene-admin/places`, as far as the place list reads it. */
export type AdminPlaceGrant = { place_id: string; world?: string; entity_id?: string };

/**
 * The scenes the wallet is only an admin of, one place each. A world grant names its world and
 * active scene, matched among `worldScenes` (that world's scenes); a Genesis grant names its base
 * parcel, matched among `landScenes` (the active scenes at those parcels) by that base, since a
 * scene published over it with another base is another place. A grant that matches no scene now,
 * or a place `places` already lists under another role, adds nothing.
 */
export function adminPlaces(
  grants: AdminPlaceGrant[],
  worldScenes: Record<string, WorldScene[]>,
  landScenes: LandDeployment[],
  places: Place[],
  contentUrl: { world: (hash: string) => string; land: (hash: string) => string },
): Place[] {
  const listed = new Set(places.map(place => place.key));
  const added: Place[] = [];
  const add = (place: Place | null | undefined) => {
    if (!place || listed.has(place.key)) return;
    listed.add(place.key);
    added.push(place);
  };
  for (const grant of grants) {
    if (grant.world) {
      const scene = worldScenes[grant.world]?.find(item => item.entityId === grant.entity_id);
      if (!scene) continue;
      const [place] = worldPlaces(
        [
          {
            name: grant.world,
            owner: undefined,
            role: WorldRoleType.COLLABORATOR,
            scenes: [scene],
          },
        ],
        contentUrl.world,
      );
      add(place && { ...place, role: 'admin' });
      continue;
    }
    const base = parseCoords(grant.place_id);
    if (!base) continue;
    const key = placeKey(base);
    add(
      landScenes
        .map(deployment => landPlace(deployment, null, 'admin', contentUrl.land))
        .find(place => place?.key === key),
    );
  }
  return added;
}

/** A place catalogue row, as far as the Places pages read it. */
export type CataloguePlace = {
  id: string;
  world: boolean;
  world_name: string | null;
  base_position: string;
  user_count?: number;
};

/** Attaches the catalogue's place id to each place, matched by world and base parcel. */
export function withPlaceIds(places: Place[], catalogue: CataloguePlace[]): Place[] {
  const ids = new Map<string, string>();
  for (const row of catalogue) {
    const base = parseCoords(row.base_position);
    if (!base) continue;
    const world = row.world ? row.world_name : null;
    ids.set(placeKey(world ? { world, ...base } : base), row.id);
  }
  return places.map(place => ({ ...place, placeId: ids.get(place.key) ?? place.placeId }));
}

/** People in each place right now, by place key, as the catalogue counts them. */
export function liveCounts(catalogue: CataloguePlace[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of catalogue) {
    const base = parseCoords(row.base_position);
    if (!base || typeof row.user_count !== 'number') continue;
    const world = row.world ? row.world_name : null;
    counts[placeKey(world ? { world, ...base } : base)] = row.user_count;
  }
  return counts;
}

/** The Place page of a deployed scene, from its base parcel (`"x,y"`) and its world, if any. */
export function scenePlaceHref(base: string, world?: string | null): string {
  const [x, y] = base.split(',').map(Number);
  return placePath({ key: placeKey(world ? { world, x, y } : { x, y }), placeId: null });
}

/**
 * A World or LAND the wallet holds with no scene published on it. The scene tools don't apply to
 * it, so its row in the Places list opens its World or LAND page instead of a place page.
 */
export type EmptyHolding = {
  /** `world:<name>` or `land:<id>`. */
  key: string;
  kind: 'world' | 'land';
  name: string;
  role: PlaceRole;
  path: string;
};

/** The page of the World or LAND a place is published on, where its settings and roles live. */
export function holdingPath(place: Place): string | null {
  // A streamer and a scene admin have no part in the World or LAND itself.
  if (place.role === 'streamer' || place.role === 'admin') return null;
  if (place.world) return `/places/world/${encodeURIComponent(place.world)}`;
  if (place.landId) return `/places/land/${encodeURIComponent(place.landId)}`;
  return null;
}

/**
 * The Worlds among `names` and the LAND among `lands` that no place in `places` is on. `names`
 * are the NAMEs the wallet owns or may deploy to; `address` tells its own from the others.
 */
export function emptyHoldings(
  names: { subdomain: string; nftOwnerAddress?: string }[],
  lands: Land[],
  places: Place[],
  address: string,
): EmptyHolding[] {
  const worldsInUse = new Set(places.flatMap(place => (place.world ? [place.world] : [])));
  // A scene can span LAND held separately, and records only one of them as its own, so a LAND is
  // in use when any Genesis City place covers one of its parcels.
  const parcelsInUse = new Set(places.flatMap(place => (place.world ? [] : place.parcels)));
  const seen = new Set<string>();
  const worlds = names.flatMap(({ subdomain, nftOwnerAddress }): EmptyHolding[] => {
    if (worldsInUse.has(subdomain) || seen.has(subdomain)) return [];
    seen.add(subdomain);
    return [
      {
        key: `world:${subdomain}`,
        kind: 'world',
        name: subdomain,
        role: nftOwnerAddress?.toLowerCase() === address.toLowerCase() ? 'owner' : 'collaborator',
        path: `/places/world/${encodeURIComponent(subdomain)}`,
      },
    ];
  });
  const empty = lands
    .filter(land => !ownedCoords([land]).some(([x, y]) => parcelsInUse.has(coordsToId(x, y))))
    .map(
      (land): EmptyHolding => ({
        key: `land:${land.id}`,
        kind: 'land',
        name: land.name || (land.x !== undefined ? coordsToId(land.x, land.y ?? 0) : land.id),
        role: landRole(land.role),
        path: `/places/land/${encodeURIComponent(land.id)}`,
      }),
    );
  return [...worlds, ...empty];
}
