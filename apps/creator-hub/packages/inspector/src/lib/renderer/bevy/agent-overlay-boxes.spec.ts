import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createOverlayBoxes, type OverlayBoxes } from '../../../../agents/bevy/src/overlay-boxes';

type Part = { box: number; shown: boolean };

/** The editor agent draws a tool's overlay with boxes it hides and uses again. */
describe('createOverlayBoxes', () => {
  let parts: Part[];
  let overlays: OverlayBoxes<number>;
  const shown = () => parts.filter(part => part.shown).map(part => part.box);
  const boxes = (count: number) => () => Array.from({ length: count }, (_, i) => i);

  beforeEach(() => {
    parts = [];
    overlays = createOverlayBoxes<Part, number>({
      create: () => {
        const part = { box: -1, shown: true };
        parts.push(part);
        return part;
      },
      place: (part, box) => {
        part.box = box;
      },
      setShown: (part, isShown) => {
        part.shown = isShown;
      },
    });
  });

  it('should draw nothing until the flush', () => {
    overlays.set('cursor', boxes(3));
    expect(shown()).toEqual([]);
    overlays.flush();
    expect(shown()).toEqual([0, 1, 2]);
  });

  it('should hide the boxes a smaller overlay leaves over, and show them again', () => {
    for (const count of [4, 1, 3]) {
      overlays.set('cursor', boxes(count));
      overlays.flush();
      expect(shown()).toHaveLength(count);
    }
    expect(parts).toHaveLength(4);
  });

  it('should hide every box of a cleared overlay and leave the others', () => {
    overlays.set('cursor', boxes(2));
    overlays.set('path', () => [7]);
    overlays.flush();
    overlays.set('cursor', () => []);
    overlays.flush();
    expect(shown()).toEqual([7]);
  });

  it('should draw only the latest of the requests queued between two updates', () => {
    const stale = vi.fn(boxes(7200));
    for (let i = 0; i < 100; i++) overlays.set('cursor', stale);
    overlays.set('cursor', boxes(2));
    overlays.flush();
    expect(stale).not.toHaveBeenCalled();
    expect(parts).toHaveLength(2);
  });
});
