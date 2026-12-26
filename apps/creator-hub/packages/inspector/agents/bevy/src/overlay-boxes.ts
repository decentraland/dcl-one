/**
 * Keeps the boxes a tool overlay is drawn with, free of engine imports so the inspector's
 * tests can run it.
 *
 * Boxes are never removed, only hidden and used again. The brush cursor gains and loses
 * thousands of them as it moves, and the SDK's search for a free entity id takes time cubic
 * in the entities removed since the last update: enough for the engine to give the agent up
 * as not responding, and the camera, gizmos and tools with it.
 */

/** How the boxes reach the engine. */
export interface BoxDrawing<Handle, Box> {
  create(): Handle;
  place(handle: Handle, box: Box): void;
  setShown(handle: Handle, shown: boolean): void;
}

export interface OverlayBoxes<Box> {
  /** Ask for an overlay's boxes; the latest request before a flush is the one drawn. */
  set(id: string, boxes: () => Box[]): void;
  /** Draw what was asked for since the last flush. Run once per engine update. */
  flush(): void;
}

export function createOverlayBoxes<Handle, Box>(
  drawing: BoxDrawing<Handle, Box>,
): OverlayBoxes<Box> {
  const overlays = new Map<string, { handles: Handle[]; shown: number }>();
  const pending = new Map<string, () => Box[]>();

  const draw = (id: string, boxes: Box[]) => {
    const overlay = overlays.get(id) ?? { handles: [], shown: 0 };
    overlays.set(id, overlay);
    boxes.forEach((box, i) => {
      if (i === overlay.handles.length) overlay.handles.push(drawing.create());
      else if (i >= overlay.shown) drawing.setShown(overlay.handles[i], true);
      drawing.place(overlay.handles[i], box);
    });
    for (let i = boxes.length; i < overlay.shown; i++) drawing.setShown(overlay.handles[i], false);
    overlay.shown = boxes.length;
  };

  return {
    set: (id, boxes) => {
      pending.set(id, boxes);
    },
    flush: () => {
      const requests = [...pending];
      pending.clear();
      for (const [id, boxes] of requests) draw(id, boxes());
    },
  };
}
