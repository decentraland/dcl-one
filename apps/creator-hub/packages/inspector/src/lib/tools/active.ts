import { useSyncExternalStore } from 'react';

import type { SdkContextValue } from '../sdk/context';
import { getActiveDataLayer, getAssetCatalog } from '../../redux/data-layer';
import { removeAssetFiles, supportsBatchRemoval } from '../data-layer/remove-assets';
import { store } from '../../redux/store';
import type { ToolDataLayer } from './context';
import { createToolContext } from './context';
import { createToolCatalog } from './catalog';
import { registerPendingWork } from './history';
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

/**
 * Files deleted per call. Hosts that don't know `editFollows` close an undo step 100 ms after its
 * last file change, so a long deletion goes in calls that each keep the step open.
 */
const REMOVE_BATCH = 32;

let active: ActiveTool | null = null;
let session: ToolSession | null = null;
let cleanup: (() => void) | null = null;
/** Increments on every switch, so a slow activation that lost the race disposes itself. */
let generation = 0;
/** The last closed session's unfinished saves: the next one reads the files after them. */
let closing: Promise<void> = Promise.resolve();
/** The open tool saved files the editor's list of the scene's assets doesn't have yet. */
let savedFiles = false;
/** Files tools saved that the list of the scene's assets has not been seen to have. */
const unlisted = new Set<string>();

/** Whether the scene has the file, by `listed` or because a tool saved it since that was read. */
export function hasSceneFile(path: string, listed: boolean): boolean {
  if (listed) unlisted.delete(path);
  return listed || unlisted.has(path);
}

/** Waits for the saves of the open tool and of one just closed. */
export async function settleTool(): Promise<void> {
  await Promise.all([closing, session?.settled?.()]);
}

// An undo or redo waits for them.
registerPendingWork(settleTool);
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
  const settled = session?.dispose();
  if (settled) closing = settled.catch(() => undefined);
  if (session) void closing.then(refreshCatalog);
  session = null;
  if (active) {
    active = null;
    notify();
  }
}

/** List the scene's assets again: until then its inspector calls a model just saved missing. */
function refreshCatalog() {
  if (!savedFiles) return;
  savedFiles = false;
  store.dispatch(getAssetCatalog());
}

/** The files are the same for all, but a tool's edits go to the undo history of what is on screen. */
export function dataLayerFor(): ToolDataLayer {
  const dataLayer = getActiveDataLayer();
  if (!dataLayer) throw new Error('The data layer is not connected');
  return {
    getFile: req => dataLayer.getFile(req),
    getFilesSizes: req => dataLayer.getFilesSizes(req),
    importAsset: req => {
      savedFiles = true;
      for (const file of req.content.keys()) {
        unlisted.add([req.basePath, req.assetPackageName, file].filter(Boolean).join('/'));
      }
      return dataLayer.importAsset(req);
    },
    saveFile: req => dataLayer.saveFile(req),
    removeReplaced: async ({ filePaths }) => {
      const removed: string[] = [];
      // An older host would replace the write's undo entry with the deletion's.
      if (!(await supportsBatchRemoval(dataLayer))) return { removed };
      for (let i = 0; i < filePaths.length; i += REMOVE_BATCH) {
        const batch = filePaths.slice(i, i + REMOVE_BATCH);
        const result = await removeAssetFiles(dataLayer, batch, { editFollows: true });
        for (const path of result.removed) unlisted.delete(path);
        removed.push(...result.removed);
        if (result.error) {
          console.warn('Could not delete the files an edit replaced', result.error);
          break;
        }
      }
      return { removed };
    },
    // An "orphan" may still be what an undo step points back to (a chunk replaced by a stroke
    // before the tool was closed and opened again, or, on a WS host, before an editor reload),
    // and the host deletes it for good: only while there is no undo history is one safe to delete.
    removeFiles: async req => {
      if (!(await undoHistoryIsEmpty(dataLayer))) return undefined;
      for (const path of req.filePaths) unlisted.delete(path);
      return dataLayer.removeFiles(req);
    },
    discardFiles: req => dataLayer.removeFiles(req),
  };
}

async function undoHistoryIsEmpty(
  dataLayer: NonNullable<ReturnType<typeof getActiveDataLayer>>,
): Promise<boolean> {
  try {
    const { canUndo, canRedo } = await dataLayer.getUndoRedoState({});
    return !canUndo && !canRedo;
  } catch {
    return false;
  }
}

/** Start a tool, and with `first` make that its first action. */
export async function activateTool(
  tool: EditorTool,
  sdk: SdkContextValue,
  first?: unknown,
): Promise<void> {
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
  await closing;
  if (mine !== generation) return;

  const next = await tool.activate(ctx);
  if (mine !== generation) {
    void next.dispose();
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
  if (first !== undefined) await next.perform(first);
}
