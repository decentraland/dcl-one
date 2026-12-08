import { useSyncExternalStore } from 'react';

import type { SdkContextValue } from '../sdk/context';
import { getDataLayerInterface } from '../../redux/data-layer';
import { getConfig } from '../logic/config';
import type { ToolDataLayer } from './context';
import { createToolContext } from './context';
import { createToolCatalog } from './catalog';
import type { EditorTool, ToolSession } from './types';

/**
 * The tool the creator is using, if any. A session is not serializable, so it lives here
 * rather than in Redux; components read it through {@link useActiveTool}.
 */
export type ActiveTool = {
  tool: EditorTool;
  state: unknown;
  perform(action: unknown): Promise<void>;
};

let active: ActiveTool | null = null;
let session: ToolSession | null = null;
let cleanup: (() => void) | null = null;
/** Increments on every switch, so a slow activation that lost the race disposes itself. */
let generation = 0;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getActiveTool(): ActiveTool | null {
  return active;
}

export function useActiveTool(): ActiveTool | null {
  return useSyncExternalStore(subscribe, getActiveTool, getActiveTool);
}

export function deactivateTool(): void {
  generation++;
  cleanup?.();
  cleanup = null;
  session?.dispose();
  session = null;
  if (active) {
    active = null;
    notify();
  }
}

export function dataLayerFor(): ToolDataLayer {
  const dataLayer = getDataLayerInterface();
  if (!dataLayer) throw new Error('The data layer is not connected');
  const onWsHost = !!getConfig().dataLayerRpcWsUrl;
  return {
    getFile: req => dataLayer.getFile(req),
    getFilesSizes: req => dataLayer.getFilesSizes(req),
    importAsset: req => dataLayer.importAsset(req),
    saveFile: req => dataLayer.saveFile(req),
    // A WS host keeps its undo history across editor reloads, so an "orphan" there may
    // still be what an undo step points back to; only while it has none is one safe to delete.
    removeFiles: async req => {
      if (onWsHost && !(await undoHistoryIsEmpty(dataLayer))) return undefined;
      return dataLayer.removeFiles(req);
    },
    discardFiles: req => dataLayer.removeFiles(req),
    removeTracked: async ({ filePaths }) => {
      try {
        await dataLayer.removeAssets({ paths: filePaths });
        return true;
      } catch (error) {
        // An older host without the batch removal: removing the files one by one there could
        // end the pending undo step early, so leave them to the next load's cleanup.
        console.warn('Could not remove replaced tool files in the undo step', error);
        return false;
      }
    },
  };
}

async function undoHistoryIsEmpty(
  dataLayer: NonNullable<ReturnType<typeof getDataLayerInterface>>,
): Promise<boolean> {
  try {
    const { canUndo, canRedo } = await dataLayer.getUndoRedoState({});
    return !canUndo && !canRedo;
  } catch {
    return false;
  }
}

export async function activateTool(tool: EditorTool, sdk: SdkContextValue): Promise<void> {
  deactivateTool();
  const mine = ++generation;
  const dataLayer = dataLayerFor();
  const ctx = createToolContext({
    manifest: tool.manifest,
    engine: sdk.engine,
    operations: sdk.operations,
    dataLayer,
    surface: sdk.renderer.tools ?? null,
    catalog: createToolCatalog(dataLayer),
  });

  sdk.operations.updateSelectedEntity(sdk.engine.RootEntity, false);
  await sdk.operations.dispatch();

  const next = await tool.activate(ctx);
  if (mine !== generation) {
    next.dispose();
    return;
  }
  session = next;
  const perform = (action: unknown) => next.perform(action);
  active = { tool, state: next.getState(), perform };
  cleanup = next.onStateChange(state => {
    active = { tool, state, perform };
    notify();
  });
  notify();
}
