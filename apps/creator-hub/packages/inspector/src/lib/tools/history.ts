/**
 * Every undo and redo the editor applies goes through the inspector (the toolbar, the
 * keyboard, the AI assistant's "Undo AI changes"), whichever host holds the history, so
 * the inspector can tell tools once one has landed. A tool needs this for an undo that
 * changed only its own files: no component changes, so no scene change reaches it.
 */
const listeners = new Set<() => void>();

/** Call once an undo or redo has been applied by the data layer. */
export function notifyHistoryApplied(): void {
  for (const listener of [...listeners]) listener();
}

export function onHistoryApplied(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
