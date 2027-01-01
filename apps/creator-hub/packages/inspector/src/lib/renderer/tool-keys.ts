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

const used = new WeakSet<Event>();
/** The key of the last press a tool used, until it goes up. */
let usedKey: string | null = null;

/** Whether a tool used this key event, so the editor's own shortcuts must not act on it too. */
export const usedByTool = (event: Event) => used.has(event);

/** Hand a DOM key press to tool listeners; true when one of them used it. */
export function dispatchToolKey(
  listeners: Iterable<(event: ToolKeyEvent) => boolean | void>,
  event: KeyboardEvent,
): boolean {
  const up = event.type === 'keyup';
  if (isTyping(event)) return false;
  const take = () => {
    used.add(event);
    event.preventDefault();
    event.stopPropagation();
  };
  if (!up && event.repeat && event.key !== '[' && event.key !== ']') {
    // Held on, the key is still the tool's.
    if (event.key !== usedKey) return false;
    take();
    return true;
  }
  const toolEvent: ToolKeyEvent = {
    key: event.key,
    phase: up ? 'up' : 'down',
    modifiers: { shift: event.shiftKey, ctrl: event.ctrlKey || event.metaKey, alt: event.altKey },
  };
  let isUsed = false;
  for (const listener of listeners) isUsed = listener(toolEvent) === true || isUsed;
  if (!up) usedKey = isUsed ? event.key : null;
  else if (event.key === usedKey) usedKey = null;
  if (isUsed) take();
  return isUsed;
}
