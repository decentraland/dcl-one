import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';

import dataLayerReducer, {
  ErrorType,
  clearError,
  connected,
  error,
  reconnect,
} from '../../../redux/data-layer';
import SocketConnection, { OPERATION_ERROR_VISIBLE_MS } from './SocketConnection';

const createStore = () => configureStore({ reducer: { dataLayer: dataLayerReducer } });
let store: ReturnType<typeof createStore>;

const renderWarning = () =>
  render(
    <Provider store={store}>
      <SocketConnection />
    </Provider>,
  );

describe('data-layer errors', () => {
  beforeEach(() => {
    store = createStore();
  });

  it('keeps a connection error when an operation fails during it', () => {
    store.dispatch(reconnect());
    store.dispatch(error({ error: ErrorType.CreateCustomAsset }));
    expect(store.getState().dataLayer.error).toBe(ErrorType.Reconnecting);
  });

  it('lets a connection error replace an operation error', () => {
    store.dispatch(error({ error: ErrorType.CreateCustomAsset }));
    store.dispatch(error({ error: ErrorType.Disconnected }));
    expect(store.getState().dataLayer.error).toBe(ErrorType.Disconnected);
  });

  it('clears only the error it names', () => {
    store.dispatch(error({ error: ErrorType.Save }));
    store.dispatch(clearError({ error: ErrorType.CreateCustomAsset }));
    expect(store.getState().dataLayer.error).toBe(ErrorType.Save);
    store.dispatch(clearError({ error: ErrorType.Save }));
    expect(store.getState().dataLayer.error).toBeUndefined();
  });
});

describe('SocketConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store = createStore();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('dismisses a failed operation after a while', () => {
    renderWarning();
    act(() => {
      store.dispatch(error({ error: ErrorType.CreateCustomAsset }));
    });
    expect(screen.getByText('Failed to create custom item.')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(OPERATION_ERROR_VISIBLE_MS);
    });
    expect(screen.queryByText('Failed to create custom item.')).toBeNull();
    expect(store.getState().dataLayer.error).toBeUndefined();
  });

  it('shows a repeated failure for its full time', () => {
    renderWarning();
    act(() => {
      store.dispatch(error({ error: ErrorType.Save }));
    });
    act(() => {
      vi.advanceTimersByTime(OPERATION_ERROR_VISIBLE_MS - 1000);
    });
    act(() => {
      store.dispatch(error({ error: ErrorType.Save }));
    });
    act(() => {
      vi.advanceTimersByTime(OPERATION_ERROR_VISIBLE_MS - 1000);
    });
    expect(screen.getByText('Failed to save. Please try again.')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('Failed to save. Please try again.')).toBeNull();
  });

  it('keeps a connection error until the data layer reconnects', () => {
    renderWarning();
    act(() => {
      store.dispatch(reconnect());
      vi.advanceTimersByTime(OPERATION_ERROR_VISIBLE_MS * 5);
    });
    expect(screen.getByText('Disconnected. Trying to reconnect...')).toBeTruthy();

    act(() => {
      store.dispatch(connected({ dataLayer: undefined }));
    });
    expect(screen.queryByText('Disconnected. Trying to reconnect...')).toBeNull();
  });
});
