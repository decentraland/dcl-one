import type React from 'react';

export function isErrorMessage(error?: boolean | string): boolean {
  return !!error && typeof error === 'string';
}

// Constant for mixed/indeterminate values in multi-entity editing
export const MIXED_VALUE = '--';

// Helper function to check if a value is a mixed value
export const isMixedValue = (value: unknown): boolean => value === MIXED_VALUE;

/** On a label's mouseenter: only one cut off by its box gets a tooltip with its full text. */
export function showFullTextWhenCut(e: React.MouseEvent<HTMLElement>): void {
  const el = e.currentTarget;
  el.title = el.scrollWidth > el.clientWidth ? (el.textContent ?? '') : '';
}
