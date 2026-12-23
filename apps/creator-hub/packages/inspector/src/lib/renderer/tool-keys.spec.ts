import { describe, expect, it, vi } from 'vitest';

import { dispatchToolKey } from './tool-keys';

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
});
