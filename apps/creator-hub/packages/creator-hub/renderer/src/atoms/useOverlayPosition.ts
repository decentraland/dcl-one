import type { RefObject } from 'react';
import { useLayoutEffect, useRef, useState } from 'react';

export type OverlaySide = 'top' | 'bottom' | 'left' | 'right';
export type OverlayPlacement = OverlaySide | `${OverlaySide}-start` | `${OverlaySide}-end`;
export type OverlayAnchor = Element | { getBoundingClientRect: () => DOMRect } | null | undefined;

export type OverlayPositionOptions = {
  placement?: OverlayPlacement;
  offset?: number;
  crossOffset?: number;
  flip?: boolean;
  edge?: number;
};

export type OverlayPosition = {
  left: number;
  top: number;
  placement: OverlayPlacement;
  anchorWidth: number;
  ready: boolean;
};

type Box = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};
type Size = { width: number; height: number };

const OPPOSITE: Record<OverlaySide, OverlaySide> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
};
const UNPLACED: OverlayPosition = {
  left: 0,
  top: 0,
  placement: 'bottom-start',
  anchorWidth: 0,
  ready: false,
};

export function computeOverlayPosition(
  anchor: Box,
  size: Size,
  viewport: Size,
  {
    placement = 'bottom-start',
    offset = 0,
    crossOffset = 0,
    flip = true,
    edge = 8,
  }: OverlayPositionOptions = {},
): { left: number; top: number; placement: OverlayPlacement } {
  const [side, align = 'center'] = placement.split('-') as [OverlaySide, ('start' | 'end')?];
  const vertical = side === 'top' || side === 'bottom';
  const along = (start: number, length: number, own: number) =>
    (align === 'start'
      ? start
      : align === 'end'
        ? start + length - own
        : start + length / 2 - own / 2) + crossOffset;
  const at = (s: OverlaySide) => ({
    left:
      s === 'right'
        ? anchor.right + offset
        : s === 'left'
          ? anchor.left - offset - size.width
          : along(anchor.left, anchor.width, size.width),
    top:
      s === 'bottom'
        ? anchor.bottom + offset
        : s === 'top'
          ? anchor.top - offset - size.height
          : along(anchor.top, anchor.height, size.height),
  });
  const maxLeft = viewport.width - edge - size.width;
  const maxTop = viewport.height - edge - size.height;
  const fits = (s: OverlaySide) => {
    const p = at(s);
    return vertical ? p.top >= edge && p.top <= maxTop : p.left >= edge && p.left <= maxLeft;
  };
  const placed = !flip || fits(side) || !fits(OPPOSITE[side]) ? side : OPPOSITE[side];
  const p = at(placed);
  return {
    left: Math.max(edge, Math.min(p.left, maxLeft)),
    top: Math.max(edge, Math.min(p.top, maxTop)),
    placement: (align === 'center' ? placed : `${placed}-${align}`) as OverlayPlacement,
  };
}

export function useOverlayPosition(
  open: boolean,
  anchor: OverlayAnchor,
  floating: RefObject<HTMLElement | null>,
  {
    placement = 'bottom-start',
    offset = 0,
    crossOffset = 0,
    flip = true,
    edge = 8,
  }: OverlayPositionOptions = {},
): OverlayPosition {
  const [position, setPosition] = useState<OverlayPosition>(UNPLACED);
  // The last position asked for, compared instead of the state an updater gets: React 18 replays updates on stale state,
  // so the updater kept returning a new object and the commit looped until "Maximum update depth exceeded".
  const placed = useRef<OverlayPosition>(UNPLACED);
  const place = (next: OverlayPosition) => {
    placed.current = next;
    setPosition(next);
  };
  const measure = useRef(() => {});
  const anchored = open && !!anchor;
  const element = anchor instanceof Element ? anchor : null;

  useLayoutEffect(() => {
    measure.current = () => {
      const surface = floating.current;
      if (!surface || !anchor) return;
      const rect = anchor.getBoundingClientRect();
      const own = surface.getBoundingClientRect();
      const next = computeOverlayPosition(
        rect,
        { width: own.width, height: own.height },
        { width: window.innerWidth, height: window.innerHeight },
        { placement, offset, crossOffset, flip, edge },
      );
      const prev = placed.current;
      if (
        prev.ready &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.placement === next.placement &&
        prev.anchorWidth === rect.width
      )
        return;
      place({ ...next, anchorWidth: rect.width, ready: true });
    };
    if (anchored) measure.current();
  });

  useLayoutEffect(() => {
    if (!anchored) return;
    return () => place(UNPLACED);
  }, [anchored]);

  useLayoutEffect(() => {
    if (!anchored) return;
    const remeasure = () => measure.current();
    window.addEventListener('scroll', remeasure, true);
    window.addEventListener('resize', remeasure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(remeasure);
    if (observer && floating.current) observer.observe(floating.current);
    if (observer && element) observer.observe(element);
    return () => {
      window.removeEventListener('scroll', remeasure, true);
      window.removeEventListener('resize', remeasure);
      observer?.disconnect();
    };
  }, [anchored, element, floating]);

  return position;
}
