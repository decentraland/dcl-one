import type { DataLayerRpcClient } from './types';

const CHECK_MS = 250;
const CHECKS = 40;

/**
 * Waits until the host has filed an edit as something to undo, which also empties what there is to
 * redo. It does so once the scene is saved, and with new files or many entities that is after the
 * editor asked whether there is one.
 */
export async function waitForUndo(dataLayer: DataLayerRpcClient): Promise<void> {
  for (let check = 0; check < CHECKS; check++) {
    const { canUndo, canRedo } = await dataLayer.getUndoRedoState({});
    if (canUndo && !canRedo) return;
    await new Promise(resolve => setTimeout(resolve, CHECK_MS));
  }
}
