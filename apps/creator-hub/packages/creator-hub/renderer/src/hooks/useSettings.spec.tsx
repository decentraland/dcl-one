import { act, renderHook } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { settings as preload } from '#preload';
import { createTestStore } from '../../tests/utils/testStore';

import { useSettings } from './useSettings';

describe('when a setting is saved before the stored ones have loaded', () => {
  afterEach(() => vi.restoreAllMocks());

  it('should send only that setting and keep the language', async () => {
    window.history.replaceState(null, '', '/');
    const save = vi.spyOn(preload, 'updateAppSettings').mockResolvedValue(undefined);
    const store = createTestStore();
    const { result } = renderHook(() => useSettings(), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const { locale } = store.getState().translation;

    await act(async () =>
      result.current.updateAppSettings({ ...result.current.settings, aiAssistant: false }),
    );

    expect(save.mock.calls[0][0]).toEqual({ aiAssistant: false });
    expect(result.current.settings.aiAssistant).toBe(false);
    expect(store.getState().translation.locale).toBe(locale);
  });
});
