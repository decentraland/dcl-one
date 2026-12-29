/** Who wrote a line: the preview process the host runs, or the scene played in the editor. */
export type DebugLogSource = 'preview' | 'scene';
export type DebugLogEntry = { id: number; text: string; source: DebugLogSource };

/** Lines kept of each source, so a scene that logs every frame can't push out compile errors. */
export const MAX_ENTRIES = 1000;

let entries: DebugLogEntry[] = [];
let nextId = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function dropOldest(all: DebugLogEntry[], source: DebugLogSource): DebugLogEntry[] {
  let excess = all.filter(entry => entry.source === source).length - MAX_ENTRIES;
  return excess > 0 ? all.filter(entry => entry.source !== source || excess-- <= 0) : all;
}

export function push(lines: string[], source: DebugLogSource = 'preview') {
  if (lines.length === 0) return;
  const newEntries = lines.map(text => ({ id: nextId++, text, source }));
  entries = dropOldest(entries.concat(newEntries), source);
  notify();
}

/** Removes the lines of one source, or all of them. */
export function clear(source?: DebugLogSource) {
  entries = source ? entries.filter(entry => entry.source !== source) : [];
  notify();
}

export function getSnapshot(): DebugLogEntry[] {
  return entries;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
