import type { ToolKeyEvent } from './types';

/** Whether a key event was typed into a text field, which tools must leave alone. */
export function isTyping(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  if (!target || typeof target.tagName !== 'string') return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

/** Hand a DOM key press to tool listeners; true when one of them used it. */
export function dispatchToolKey(
  listeners: Iterable<(event: ToolKeyEvent) => boolean | void>,
  event: KeyboardEvent,
): boolean {
  const up = event.type === 'keyup';
  if (!up && event.repeat && event.key !== '[' && event.key !== ']') return false;
  if (isTyping(event)) return false;
  const toolEvent: ToolKeyEvent = {
    key: event.key,
    phase: up ? 'up' : 'down',
    modifiers: { shift: event.shiftKey, ctrl: event.ctrlKey || event.metaKey, alt: event.altKey },
  };
  let used = false;
  for (const listener of listeners) used = listener(toolEvent) === true || used;
  if (used) {
    event.preventDefault();
    event.stopPropagation();
  }
  return used;
}
