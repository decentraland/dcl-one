import { useSyncExternalStore } from 'react'

// A modal <dialog> covers the page and makes it inert, so what must stay in reach over one (the toasts) draws inside it.
let layers: HTMLElement[] = []
const listeners = new Set<() => void>()

function update(next: HTMLElement[]) {
  layers = next
  listeners.forEach(listener => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Lists an open dialog's element; the returned function takes it out. */
export function addTopLayer(element: HTMLElement): () => void {
  update([...layers, element])
  return () => update(layers.filter(layer => layer !== element))
}

/** The element of the dialog opened last, or null with none open. */
export function useTopLayer(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => layers.at(-1) ?? null,
    () => null
  )
}
