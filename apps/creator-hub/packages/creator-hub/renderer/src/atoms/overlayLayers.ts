export type OverlayLayer = {
  contains: (target: Node) => boolean;
  onEscape?: () => void;
  onOutside?: (event: Event) => void;
  modal?: boolean;
};

const layers: OverlayLayer[] = [];
// Presses that closed a layer as outside presses. The close can commit before the press reaches the layer under it.
const outsidePresses = new WeakSet<Event>();

// Escape goes to the top layer only and stops there, so no other Escape handler on the page closes its surface too.
// A modal top layer also stops Escape when it does not close on it. An Escape that ends an IME composition is for the field.
function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing) return;
  const top = layers[layers.length - 1];
  const onEscape = top?.onEscape;
  if (!onEscape && !top?.modal) return;
  event.stopPropagation();
  event.preventDefault();
  onEscape?.();
}

// A press inside a layer is also inside every layer under it, because the upper one opened from the lower one.
function onPointerDown(event: Event) {
  const target = event.target;
  if (!(target instanceof Node)) return;
  for (const layer of [...layers].reverse()) {
    if (layer.contains(target) || layer.modal) return;
    outsidePresses.add(event);
    layer.onOutside?.(event);
  }
}

export function wasOutsidePress(event: Event): boolean {
  return outsidePresses.has(event);
}

export function isTopLayer(layer: OverlayLayer): boolean {
  return layers[layers.length - 1] === layer;
}

export function pushLayer(layer: OverlayLayer): () => void {
  if (layers.length === 0) {
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
  }
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index >= 0) layers.splice(index, 1);
    if (layers.length === 0) {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    }
  };
}
