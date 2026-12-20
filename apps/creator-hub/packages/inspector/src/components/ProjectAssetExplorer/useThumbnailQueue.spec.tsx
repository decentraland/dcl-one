import type { PropsWithChildren } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import appReducer, { modelImported, modelImportStarted } from '../../redux/app';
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
  const versionOf = (result: Queue, path: string) => result.current.versions[path] ?? 0;
  const process = (result: Queue, path: string, version = versionOf(result, path)) =>
    act(() => result.current.handleProcessed(path, true, version));
  const importAgain = (path: string, drawThumbnail = true) =>
    act(() => {
      store.dispatch(modelImportStarted(path));
      store.dispatch(modelImported({ path, drawThumbnail }));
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

  describe('when a model is imported again while its earlier file is being drawn', () => {
    const saved = new Map([
      [ROCK, 1],
      [TREE, 1],
    ]);

    it('should keep the new request when the earlier drawing ends', () => {
      const { result } = renderQueue(saved);
      importAgain(ROCK);
      const earlier = versionOf(result, ROCK);

      importAgain(ROCK);
      process(result, ROCK, earlier);
      expect(result.current.queue).toEqual([ROCK]);

      process(result, ROCK);
      expect(result.current.queue).toEqual([]);
    });

    it('should drop the earlier request when the new import came with a picture', () => {
      const { result } = renderQueue(saved);
      importAgain(ROCK);
      importAgain(ROCK, false);

      expect(result.current.queue).toEqual([]);
    });
  });

  describe('when an import starts', () => {
    it('should give the model a new version at once, so drawings of its old file stop counting', () => {
      const { result } = renderQueue(new Map());
      const before = versionOf(result, ROCK);

      act(() => {
        store.dispatch(modelImportStarted(ROCK));
      });

      expect(versionOf(result, ROCK)).toBeGreaterThan(before);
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
