import { describe, expect, it, vi } from 'vitest';

import { dispatchToolKey, usedByTool } from './tool-keys';

const keyEvent = (type: 'keydown' | 'keyup', key: string, repeat = false) =>
  ({
    type,
    key,
    repeat,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    target: null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  }) as unknown as KeyboardEvent;

describe('when handing keys to tools', () => {
  it('should tell a press from a release', () => {
    const listener = vi.fn(() => true);
    dispatchToolKey([listener], keyEvent('keydown', 'b'));
    dispatchToolKey([listener], keyEvent('keyup', 'b'));
    expect(listener.mock.calls.map(([event]) => (event as { phase: string }).phase)).toEqual([
      'down',
      'up',
    ]);
  });

  it('should drop a held key repeating, except the brush size keys', () => {
    const listener = vi.fn(() => true);
    expect(dispatchToolKey([listener], keyEvent('keydown', 'b', true))).toBe(false);
    expect(dispatchToolKey([listener], keyEvent('keydown', ']', true))).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('should keep a key a tool used from the editor for as long as it is held', () => {
    const listener = vi.fn(() => true);
    const [press, held, later] = [false, true, true].map(r => keyEvent('keydown', 'Delete', r));
    dispatchToolKey([listener], press);
    dispatchToolKey([listener], held);
    expect([press, held].map(usedByTool)).toEqual([true, true]);
    expect(listener).toHaveBeenCalledTimes(1);
    dispatchToolKey([listener], keyEvent('keyup', 'Delete'));
    dispatchToolKey([listener], later);
    expect(usedByTool(later)).toBe(false);
  });
});
