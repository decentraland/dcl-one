import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderHook, cleanup, fireEvent } from '@testing-library/react';

import { useHotkey } from './useHotkey';

afterEach(() => {
  cleanup();
});

const pressF = () => fireEvent.keyDown(document.body, { key: 'f', keyCode: 70 });

describe('when a hotkey is bound', () => {
  it('should run the callback on the key', () => {
    const onKey = vi.fn();
    renderHook(() => useHotkey(['f'], onKey, document.body));

    pressF();

    expect(onKey).toHaveBeenCalledTimes(1);
  });
});

describe('when a hotkey is disabled', () => {
  it('should not run the callback', () => {
    const onKey = vi.fn();
    renderHook(() => useHotkey(['f'], onKey, document.body, { enabled: false }));

    pressF();

    expect(onKey).not.toHaveBeenCalled();
  });

  // The gate must skip registration, not only the callback: the wrapper calls preventDefault() first,
  // which would swallow the key from its owner (the UI Designer).
  it('should leave the key alone rather than swallowing it', () => {
    renderHook(() => useHotkey(['f'], vi.fn(), document.body, { enabled: false }));

    const event = new KeyboardEvent('keydown', {
      key: 'f',
      cancelable: true,
      bubbles: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 70 });
    document.body.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
  });

  it('should bind again once it is re-enabled', () => {
    const onKey = vi.fn();
    const { rerender } = renderHook(
      ({ enabled }) => useHotkey(['f'], onKey, document.body, { enabled }),
      { initialProps: { enabled: false } },
    );

    rerender({ enabled: true });
    pressF();

    expect(onKey).toHaveBeenCalledTimes(1);
  });
});

// hotkeys.unbind(key) drops every handler for that key; Gizmos and Renderer both bind `f`, so unbind by handler.
describe('when two components bind the same key', () => {
  it('should keep one binding alive after the other unmounts', () => {
    const stays = vi.fn();
    const goes = vi.fn();
    renderHook(() => useHotkey(['f'], stays, document.body));
    const other = renderHook(() => useHotkey(['f'], goes, document.body));

    other.unmount();
    pressF();

    expect(goes).not.toHaveBeenCalled();
    expect(stays).toHaveBeenCalledTimes(1);
  });
});

// Call sites pass a list, which hotkeys-js joins comma-separated: unbind by handler must cover each key.
describe('when a hotkey binds several keys at once', () => {
  it('should release all of them on unmount', () => {
    const onKey = vi.fn();
    const { unmount } = renderHook(() => useHotkey(['f', 'g'], onKey, document.body));

    unmount();
    pressF();
    fireEvent.keyDown(document.body, { key: 'g', keyCode: 71 });

    expect(onKey).not.toHaveBeenCalled();
  });
});
