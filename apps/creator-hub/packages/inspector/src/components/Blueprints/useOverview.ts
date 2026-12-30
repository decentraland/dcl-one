import { useCallback, useSyncExternalStore } from 'react';
import type { Entity } from '@dcl/ecs';

import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { useSdk } from '../../hooks/sdk/useSdk';
import type { CopyRow, Overview } from '../../lib/sdk/blueprints';
import { areBlueprintsEnabled, EMPTY_OVERVIEW, readOverview } from '../../lib/sdk/blueprints';
import type { SdkContextEvents, SdkContextValue } from '../../lib/sdk/context';
import { getTop } from '../../lib/sdk/stage';

type Store = {
  get: () => Overview;
  subscribe: (listener: () => void) => () => void;
};

/**
 * One for each engine, or null while blueprints are off: every row of the tree asks, and only one
 * of them has to look.
 */
const stores = new WeakMap<SdkContextValue, Store | null>();

const isSameRow = (a: CopyRow, b: CopyRow | undefined) =>
  a.isCopy === b?.isCopy && a.changes === b.changes;

function createStore({ engine, components, events }: SdkContextValue): Store {
  const listeners = new Set<() => void>();
  let overview = EMPTY_OVERVIEW;
  let isStale = true;
  let isScheduled = false;

  const refresh = () => {
    const { rows, ...rest } = readOverview(engine);
    const before = overview.rows;
    // The same object for the same row, so that only the rows that changed render again.
    const kept = [...rows].map(([entity, row]): [Entity, CopyRow] => {
      const known = before.get(entity);
      return [entity, known && isSameRow(row, known) ? known : row];
    });
    overview = { ...rest, rows: new Map(kept) };
    isStale = false;
  };
  const handleChange = ({ component }: SdkContextEvents['change']) => {
    if (component?.componentId !== components.BlueprintInstance.componentId) return;
    isStale = true;
    if (isScheduled) return;
    isScheduled = true;
    queueMicrotask(() => {
      isScheduled = false;
      for (const listener of [...listeners]) listener();
    });
  };

  return {
    get() {
      if (isStale) refresh();
      return overview;
    },
    subscribe(listener) {
      if (!listeners.size) {
        events.on('change', handleChange);
        isStale = true;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) events.off('change', handleChange);
      };
    },
  };
}

function getStore(sdk: SdkContextValue): Store | null {
  const known = stores.get(sdk);
  if (known !== undefined) return known;
  const store = areBlueprintsEnabled() ? createStore(sdk) : null;
  stores.set(sdk, store);
  return store;
}

const NOT_SUBSCRIBED = () => () => {};

function useStore<T>(sdk: SdkContextValue | undefined | null, select: (overview: Overview) => T) {
  const store = sdk ? getStore(sdk) : null;
  return useSyncExternalStore(store?.subscribe ?? NOT_SUBSCRIBED, () =>
    select(store?.get() ?? EMPTY_OVERVIEW),
  );
}

const getAll = (overview: Overview) => overview;

/** The copies in what is on screen. */
export const useOverview = (): Overview => useStore(useSdk(), getAll);

/** The copies in the scene, also while a blueprint is on screen. */
export const useSceneOverview = (): Overview => useStore(useSceneSdk(), getAll);

/** What a row of the tree says about the copy that its entity belongs to. */
export function useCopyRow(entity: Entity | undefined): CopyRow | undefined {
  const select = useCallback(
    ({ rows }: Overview) => (entity === undefined ? undefined : rows.get(entity)),
    [entity],
  );
  return useStore(useSdk(), select);
}

/** Whether the entity is a blueprint: a copy of one, or the original while that is open. */
export function useIsBlueprint(entity: Entity): boolean {
  const sdk = useSdk();
  const row = useCopyRow(entity);
  return !!row?.isCopy || (!!sdk && getTop(sdk.engine) === entity);
}
