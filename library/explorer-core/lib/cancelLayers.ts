// Cancel layering for leaf UI (the gallery lightbox, an open dropdown). A layer registers while open; Cancel asks the topmost layer first and stops there, one layer per press.
// Cancel reaches layers as engine input, not a DOM event, so a gamepad Cancel peels them too. Nested layers mount innermost-last.
// Layers and popups share one recency counter (see useEngineSession): Cancel closes whichever opened last.

let order = 0
export function nextLayerOrder(): number {
  return ++order
}

const layers: { onCancel: () => void; order: number }[] = []

export function registerCancelLayer(onCancel: () => void): () => void {
  const layer = { onCancel, order: nextLayerOrder() }
  layers.push(layer)
  return () => {
    const i = layers.lastIndexOf(layer)
    if (i >= 0) layers.splice(i, 1)
  }
}

/** Closes the topmost layer if it opened after `openedAfter`; false when none, so dispatch falls through to popups, then panels. */
export function dispatchCancelLayer(openedAfter = 0): boolean {
  const top = layers[layers.length - 1]
  if (top == null || top.order <= openedAfter) return false
  top.onCancel()
  return true
}
