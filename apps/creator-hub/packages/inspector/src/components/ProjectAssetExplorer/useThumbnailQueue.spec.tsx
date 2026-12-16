import type { PropsWithChildren } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import appReducer, { requestThumbnail } from '../../redux/app';
import { useThumbnailQueue } from './useThumbnailQueue';

const ROCK = 'assets/Models/rock/rock.glb';
const TREE = 'assets/Models/tree/tree.glb';

function createStore() {
  return configureStore({ reducer: { app: appReducer } });
}

describe('useThumbnailQueue', () => {
  let store: ReturnType<typeof createStore>;

  const renderQueue = (saved: Map<string, unknown> | undefined, sources = [ROCK, TREE]) =>
    renderHook(() => useThumbnailQueue(sources, saved), {
      wrapper: ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>,
    });
  type Queue = ReturnType<typeof renderQueue>['result'];
  const process = (result: Queue, path: string) => act(() => result.current.handleProcessed(path));
  const importAgain = (path: string) =>
    act(() => {
      store.dispatch(requestThumbnail(path));
    });

  beforeEach(() => {
    store = createStore();
  });

  it('should queue nothing until the saved thumbnails are known', () => {
    expect(renderQueue(undefined).result.current.queue).toEqual([]);
  });

  it('should queue the models with no saved thumbnail', () => {
    expect(renderQueue(new Map([[TREE, 1]])).result.current.queue).toEqual([ROCK]);
  });

  describe('when a model was given up on', () => {
    it('should leave it out until it is imported again, and draw it once then', () => {
      const { result } = renderQueue(new Map([[TREE, 1]]));
      process(result, ROCK);
      expect(result.current.queue).toEqual([]);

      importAgain(ROCK);
      expect(result.current.queue).toEqual([ROCK]);

      process(result, ROCK);
      expect(result.current.queue).toEqual([]);
    });
  });

  describe('when a model with a saved thumbnail is replaced by an import without a picture', () => {
    it('should draw it again, since the saved one shows the earlier file', () => {
      const { result } = renderQueue(
        new Map([
          [ROCK, 1],
          [TREE, 1],
        ]),
      );
      expect(result.current.queue).toEqual([]);

      importAgain(ROCK);
      expect(result.current.queue).toEqual([ROCK]);

      process(result, ROCK);
      expect(result.current.queue).toEqual([]);
    });
  });

  describe('when the imported model is in a folder that is not shown', () => {
    it('should keep the request for when it is', () => {
      importAgain(ROCK);
      expect(renderQueue(new Map([[ROCK, 1]]), [TREE]).result.current.queue).toEqual([TREE]);
      expect(renderQueue(new Map([[ROCK, 1]]), [ROCK]).result.current.queue).toEqual([ROCK]);
    });
  });
});
