// Shared cursor-position store. The engine canvas shares this document, so one window `mousemove` gives the pointer directly.
// The listener only records coords and wakes subscribers (<Pointer>) while `hoverActive`, so idle movement never re-renders. getCursor() is always current, e.g. to anchor a nearby-avatar profile card.
let cursor = { x: 0, y: 0 }
let hoverActive = false
const listeners = new Set<() => void>()

if (typeof window !== 'undefined') {
  window.addEventListener('mousemove', (e) => {
    cursor = { x: e.clientX, y: e.clientY }
    if (hoverActive) listeners.forEach((l) => l())
  })
}

export function subscribeCursor(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => { listeners.delete(onChange) }
}

export function getCursor(): { x: number; y: number } {
  return cursor
}

/** <Pointer> toggles this so the store only re-renders it while a free-cursor hover is on screen. */
export function setCursorNotify(active: boolean): void {
  hoverActive = active
}
