import type { StoredScreen } from './sceneTools';
import { Lands } from './land';
import type { Place } from './places';
import { Worlds } from './worlds';

/** A video screen the scene's Admin Tools control: its entity and the name the creator gave it. */
export type ScreenSlot = { entity: number; name: string };

/** Where a Creator Hub scene keeps its composite; a deploy uploads it with the scene. */
const COMPOSITE_FILE = 'assets/scene/main.composite';
/** The Admin Tools component, under its first name or a later version's (`…-v1`). */
const ADMIN_TOOLS = 'asset-packs::AdminTools';

type CompositeComponent = { name?: unknown; data?: Record<string, { json?: unknown }> };
type VideoPlayer = { entity?: unknown; customName?: unknown };

/**
 * The screens a composite's Admin Tools list, in their order, each entity once. A composite with
 * no Admin Tools, or Admin Tools with no video control, has none.
 */
export function screensOf(composite: unknown): ScreenSlot[] {
  const components = (composite as { components?: unknown })?.components;
  if (!Array.isArray(components)) return [];
  const slots = new Map<number, ScreenSlot>();
  for (const component of components as CompositeComponent[]) {
    const name = typeof component?.name === 'string' ? component.name : '';
    if (name !== ADMIN_TOOLS && !name.startsWith(`${ADMIN_TOOLS}-`)) continue;
    for (const value of Object.values(component.data ?? {})) {
      const players = (value?.json as { videoControl?: { videoPlayers?: unknown } } | undefined)
        ?.videoControl?.videoPlayers;
      if (!Array.isArray(players)) continue;
      for (const player of players as VideoPlayer[]) {
        const entity = player?.entity;
        if (!Number.isInteger(entity) || slots.has(entity as number)) continue;
        const custom = typeof player.customName === 'string' ? player.customName.trim() : '';
        slots.set(entity as number, { entity: entity as number, name: custom });
      }
    }
  }
  return [...slots.values()];
}

function contentUrl(place: Pick<Place, 'kind'>) {
  const api = place.kind === 'world' ? new Worlds() : new Lands();
  return (hash: string) => api.getContentSrcUrl(hash);
}

async function json(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${url} answered ${response.status}`);
  }
  return response.json();
}

/**
 * The screens of the published scene, read from the composite it was deployed with. The content
 * server serves the entity file under its id, and the entity lists the composite's hash.
 */
export async function fetchSceneScreens(
  place: Pick<Place, 'kind' | 'entityId'>,
  signal?: AbortSignal,
): Promise<ScreenSlot[]> {
  if (!place.entityId) return [];
  const url = contentUrl(place);
  const entity = (await json(url(place.entityId), signal)) as {
    content?: { file?: unknown; hash?: unknown }[];
  };
  const file = entity?.content?.find(
    item => typeof item?.file === 'string' && item.file.toLowerCase() === COMPOSITE_FILE,
  );
  if (typeof file?.hash !== 'string') return [];
  return screensOf(await json(url(file.hash), signal));
}

/** A screen row: what the gatekeeper stores for it (an empty `src` when nothing yet) and its name. */
export type ScreenEntry = { screen: StoredScreen; name: string };

/**
 * Every screen of the scene, in the composite's order, with what the gatekeeper stores for each;
 * then any stored screen the composite does not list. `slots` is `null` when the composite could
 * not be read, which leaves the stored screens alone.
 */
export function mergeScreens(stored: StoredScreen[], slots: ScreenSlot[] | null): ScreenEntry[] {
  const byEntity = new Map(stored.map(screen => [screen.entity, screen]));
  const listed = (slots ?? []).map(slot => ({
    screen: byEntity.get(slot.entity) ?? { entity: slot.entity, src: '' },
    name: slot.name,
  }));
  const known = new Set(listed.map(entry => entry.screen.entity));
  return [
    ...listed,
    ...stored.filter(screen => !known.has(screen.entity)).map(screen => ({ screen, name: '' })),
  ];
}
