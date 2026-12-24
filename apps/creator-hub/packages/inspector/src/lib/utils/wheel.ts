import type React from 'react';

/**
 * A wheel handler for a panel whose list is only part of it: the wheel scrolls the list matching
 * `scroller` from anywhere in the panel, such as the toolbar above the list.
 */
export function scrollOnWheel(scroller: string) {
  return (event: React.WheelEvent<HTMLElement>) => {
    const root = event.currentTarget;
    const target = event.target as Element;
    // Portaled menus bubble here through React; the list scrolls itself when the pointer is on it.
    if (!root.contains(target) || target.closest(scroller)) return;
    root.querySelector(scroller)?.scrollBy({ top: event.deltaY });
  };
}
