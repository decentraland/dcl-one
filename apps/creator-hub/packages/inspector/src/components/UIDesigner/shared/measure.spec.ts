import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Entity } from '@dcl/ecs';

import { YGU_PERCENT, YGU_POINT } from '../../../lib/sdk/ui-transform-constants';

const elements = new Map<number, HTMLElement>();

vi.mock('./node-registry', () => ({
  getNodeElement: (entity: unknown) => elements.get(Number(entity)),
}));

import {
  axisForPath,
  convertLength,
  measureParentBox,
  offsetInParent,
  setCanvasScale,
} from './measure';

const NODE = 1 as unknown as Entity;

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

// happy-dom does no layout, so every rect is stated outright — which is what makes
// the arithmetic (and the edges it must and must not subtract) testable at all.
function box(el: HTMLElement, rect: Box): HTMLElement {
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
    }) as DOMRect;
  return el;
}

function tree(opts: {
  parent: Box;
  child: Box;
  border?: number;
  padding?: number;
  absolute?: boolean;
}): { parent: HTMLElement; child: HTMLElement } {
  const parent = box(document.createElement('div'), opts.parent);
  if (opts.border) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      parent.style.setProperty(`border-${side.toLowerCase()}-style`, 'solid');
      parent.style.setProperty(`border-${side.toLowerCase()}-width`, `${opts.border}px`);
    }
  }
  if (opts.padding) parent.style.setProperty('padding', `${opts.padding}px`);
  const child = box(document.createElement('div'), opts.child);
  child.style.setProperty('position', opts.absolute ? 'absolute' : 'relative');
  parent.appendChild(child);
  document.body.appendChild(parent);
  elements.set(1, child);
  return { parent, child };
}

function offsetOf(t: { parent: HTMLElement; child: HTMLElement }) {
  const { top, left } = offsetInParent(t.child, t.parent);
  return { top: Math.round(top), left: Math.round(left) };
}

describe('measuring the canvas DOM', () => {
  beforeEach(() => {
    elements.clear();
    document.body.replaceChildren();
    setCanvasScale(1);
  });

  describe("when measuring a node's offset in its parent", () => {
    it('should measure from the parent box when the parent has no edges', () => {
      const t = tree({
        parent: { top: 100, left: 100, width: 400, height: 300 },
        child: { top: 120, left: 140, width: 50, height: 20 },
      });
      expect(offsetOf(t)).toEqual({ top: 20, left: 40 });
    });

    it("should measure from inside the parent's border", () => {
      const t = tree({
        parent: { top: 100, left: 100, width: 400, height: 300 },
        child: { top: 120, left: 140, width: 50, height: 20 },
        border: 4,
      });
      expect(offsetOf(t)).toEqual({ top: 16, left: 36 });
    });

    it("should keep the parent's padding in the offset", () => {
      const t = tree({
        parent: { top: 100, left: 100, width: 400, height: 300 },
        child: { top: 120, left: 140, width: 50, height: 20 },
        padding: 20,
      });
      expect(offsetOf(t)).toEqual({ top: 20, left: 40 });
    });

    it('should descale the rect but not the declared border', () => {
      setCanvasScale(2);
      const t = tree({
        parent: { top: 0, left: 0, width: 800, height: 600 },
        child: { top: 68, left: 108, width: 100, height: 40 },
        border: 4,
      });
      expect(offsetOf(t)).toEqual({ top: 30, left: 50 });
    });
  });

  describe("when measuring the box a node's percentages resolve against", () => {
    const PARENT = {
      parent: { top: 0, left: 0, width: 200, height: 100 },
      child: { top: 0, left: 0, width: 10, height: 10 },
    };

    it('should give an in-flow node the content box', () => {
      tree({ ...PARENT, border: 2, padding: 10 });
      expect(measureParentBox(NODE)).toEqual({ width: 176, height: 76 });
    });

    it('should give an absolute node the padding box', () => {
      tree({ ...PARENT, border: 2, padding: 10, absolute: true });
      expect(measureParentBox(NODE)).toEqual({ width: 196, height: 96 });
    });

    it('should descale the parent rect at zoom', () => {
      setCanvasScale(0.5);
      tree(PARENT);
      expect(measureParentBox(NODE)).toEqual({ width: 400, height: 200 });
    });
  });

  describe('when picking the parent dimension a percentage resolves against', () => {
    it('should resolve a size against its own axis', () => {
      expect(axisForPath('width')).toBe('width');
      expect(axisForPath('height')).toBe('height');
      expect(axisForPath('minHeight')).toBe('height');
      expect(axisForPath('maxWidth')).toBe('width');
    });

    // Yoga's computeFlexStartPosition takes the axis's own size, and CSS resolves
    // top/bottom against the containing block height.
    it('should resolve a position inset against its own axis', () => {
      expect(axisForPath('positionTop')).toBe('height');
      expect(axisForPath('positionBottom')).toBe('height');
      expect(axisForPath('positionLeft')).toBe('width');
      expect(axisForPath('positionRight')).toBe('width');
    });

    // ...but computeFlexStartMargin/Padding take a widthSize on EVERY axis, so a
    // vertical margin of 50% inside a 200x100 parent is 100px, not 50px.
    it('should resolve every margin and padding edge against width', () => {
      for (const path of [
        'marginTop',
        'marginRight',
        'marginBottom',
        'marginLeft',
        'paddingTop',
        'paddingRight',
        'paddingBottom',
        'paddingLeft',
      ]) {
        expect(axisForPath(path)).toBe('width');
      }
    });

    it('should convert a vertical margin and a top inset differently', () => {
      tree({
        parent: { top: 0, left: 0, width: 200, height: 100 },
        child: { top: 0, left: 0, width: 10, height: 10 },
      });
      const parent = measureParentBox(NODE)!;
      const toPx = (path: string) =>
        convertLength(50, YGU_PERCENT, YGU_POINT, parent[axisForPath(path)]);
      expect(toPx('marginTop')).toBe(100);
      expect(toPx('paddingBottom')).toBe(100);
      expect(toPx('positionTop')).toBe(50);
      expect(toPx('height')).toBe(50);
    });
  });
});
