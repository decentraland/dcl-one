import { useEffect, useMemo, useState } from 'react';

import type { WearableCategory } from '../../../lib/logic/wearables';
import { isSceneWearableCategory } from '../../../lib/logic/wearables';
import type { WearableItem } from './catalog';
import { fetchBaseWearables, fitsBodyShape, searchCatalogWearables } from './catalog';

const SEARCH_DEBOUNCE_MS = 300;

type Remote = {
  items: WearableItem[];
  loading: boolean;
  error?: string;
};

export type WearableSearch = {
  scene: WearableItem[];
  base: Remote;
  catalog: Remote;
};

export function matchesName(item: WearableItem, search: string): boolean {
  const term = search.trim().toLowerCase();
  return !term || item.name.toLowerCase().includes(term);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The wearables of one slot whose name matches `search`, from the scene's files, the base avatars
 * and, once there is something to search for, the published catalog (searched on the server,
 * after a pause in typing). Base and catalog items keep to those made for `bodyShape`; an empty
 * `bodyShape` (a player's own) takes every item.
 */
export function useWearableSearch(
  enabled: boolean,
  category: WearableCategory,
  search: string,
  sceneWearables: readonly WearableItem[],
  bodyShape: string,
): WearableSearch {
  const [allBase, setAllBase] = useState<Remote>({ items: [], loading: true });
  const [catalog, setCatalog] = useState<Remote>({ items: [], loading: true });

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setAllBase(previous => ({ ...previous, loading: true, error: undefined }));
    fetchBaseWearables()
      .then(items => current && setAllBase({ items, loading: false }))
      .catch(
        error => current && setAllBase({ items: [], loading: false, error: errorMessage(error) }),
      );
    return () => {
      current = false;
    };
  }, [enabled]);

  const term = search.trim();
  useEffect(() => {
    if (!enabled || !term) {
      setCatalog({ items: [], loading: false });
      return;
    }
    const controller = new AbortController();
    setCatalog(previous => ({ ...previous, loading: true, error: undefined }));
    const timer = setTimeout(() => {
      searchCatalogWearables(category, term, controller.signal)
        .then(items =>
          setCatalog({ items: items.filter($ => fitsBodyShape($, bodyShape)), loading: false }),
        )
        .catch(error => {
          if (controller.signal.aborted) return;
          setCatalog({ items: [], loading: false, error: errorMessage(error) });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, category, term, bodyShape]);

  const scene = useMemo(
    () =>
      sceneWearables.filter(
        $ =>
          ($.category === category || ($.fitsAnySlot && isSceneWearableCategory(category))) &&
          matchesName($, search),
      ),
    [sceneWearables, category, search],
  );
  const base = useMemo(
    () => ({
      ...allBase,
      items: allBase.items.filter(
        $ => $.category === category && fitsBodyShape($, bodyShape) && matchesName($, search),
      ),
    }),
    [allBase, category, search, bodyShape],
  );

  return { scene, base, catalog };
}
