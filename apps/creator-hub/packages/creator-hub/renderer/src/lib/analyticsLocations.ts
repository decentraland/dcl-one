import type { ManagedProject } from '/shared/types/manage';
import { ManagedProjectType } from '/shared/types/manage';

import { t } from '/@/modules/store/translation/utils';

import type { Land } from './land';
import { Lands, coordsToId, ownedCoords, parseCoords } from './land';
import type { MetricLocation } from './metricsApi';

export type AnalyticsPlace = {
  placeId: string;
  name: string;
  thumbnail: string;
  location: MetricLocation;
  publishedIn: string;
  lastUpdatedAt: number | null;
};

const ID_SEPARATOR = '@';

/**
 * Our own place identity. The API's `location_key` is for its logs, so this encoding carries the
 * same facts without parsing that format.
 */
export function toLocalId({ world, x, y }: MetricLocation): string {
  const coords = coordsToId(x, y);
  return world ? `world:${world}${ID_SEPARATOR}${coords}` : `land:${coords}`;
}

export function fromLocalId(placeId: string): MetricLocation | null {
  const [kind, rest] = placeId.split(':', 2);
  if (!rest || (kind !== 'world' && kind !== 'land')) return null;

  const [name, coords] = kind === 'world' ? rest.split(ID_SEPARATOR) : [undefined, rest];
  const parsed = parseCoords(coords ?? '');
  if (!parsed) return null;

  return name ? { world: name, ...parsed } : parsed;
}

function label(location: MetricLocation, scenesInWorld: number): string {
  const coords = coordsToId(location.x, location.y);
  if (!location.world) return t('analytics.list.genesis_city', { coords });
  return scenesInWorld > 1 ? `${location.world} (${coords})` : location.world;
}

function worldPlaces(projects: ManagedProject[], fallbackThumbnail: string): AnalyticsPlace[] {
  return projects
    .filter(project => project.type === ManagedProjectType.WORLD)
    .flatMap(project =>
      (project.scenes ?? []).map(({ x, y }) => {
        const location = { world: project.id, x, y };
        return {
          placeId: toLocalId(location),
          name: label(location, project.scenes?.length ?? 0),
          thumbnail: project.deployment?.thumbnail || fallbackThumbnail,
          location,
          publishedIn: project.id,
          lastUpdatedAt: project.deployment?.lastPublishedAt ?? null,
        };
      }),
    );
}

/**
 * Only parcels that hold a scene become locations: rows for empty parcels could never say anything,
 * and a large estate would exceed one request's limit.
 */
async function landPlaces(lands: Land[], fallbackThumbnail: string): Promise<AnalyticsPlace[]> {
  const coords = ownedCoords(lands);
  if (coords.length === 0) return [];

  const scenes = await new Lands().fetchLandPublishedScenes(coords);

  return scenes.flatMap(scene => {
    const location = parseCoords(scene.metadata?.scene?.base ?? '');
    if (!location) return [];

    return [
      {
        placeId: toLocalId(location),
        name: scene.metadata?.display?.title || label(location, 1),
        thumbnail: fallbackThumbnail,
        location,
        publishedIn: t('analytics.detail.place.genesis_city'),
        lastUpdatedAt: scene.timestamp ?? null,
      },
    ];
  });
}

/**
 * Every scene the signed-in wallet owns or collaborates on. Analytics enumerates nothing, so the
 * list is built from the wallet's worlds and LAND, fetched here rather than from the Manage page.
 * Deduplicated by location: two scenes on one coordinate would share metrics anyway.
 */
export async function collectAnalyticsPlaces(
  projects: ManagedProject[],
  lands: Land[],
  fallbackThumbnail: string,
): Promise<AnalyticsPlace[]> {
  const genesisCity = await landPlaces(lands, fallbackThumbnail);
  const places = [...worldPlaces(projects, fallbackThumbnail), ...genesisCity];

  return [...new Map(places.map(place => [place.placeId, place])).values()];
}
