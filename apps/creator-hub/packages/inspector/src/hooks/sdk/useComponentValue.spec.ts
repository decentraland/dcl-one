import { createElement, useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SdkContext } from '../../components/SdkProvider';
import { createLinkedScene } from '../../lib/sdk/test-linked-scene';
import { useComponentValue } from './useComponentValue';

describe('useComponentValue', () => {
  let scene: Awaited<ReturnType<typeof createLinkedScene>>;

  const useScene = () => useComponentValue(scene.sdk.engine.RootEntity, scene.sdk.components.Scene);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(SdkContext.Provider, { value: { sdk: scene.sdk } as never }, children);

  beforeEach(async () => {
    scene = await createLinkedScene({
      main: 'bin/index.js',
      display: { title: 'Castle' },
      scene: { parcels: ['0,0', '1,0', '0,1', '1,1'], base: '0,0' },
    });
    vi.spyOn(scene.sdk.operations, 'updateValue');
  });

  afterEach(() => {
    scene.dispose();
  });

  describe('when the scene loads between the first render and its effects', () => {
    let value: unknown;

    beforeEach(async () => {
      const { result } = renderHook(
        () => {
          // Layout effects run before the hook's own effects, as a message from the data layer
          // that lands right after the first render does.
          useLayoutEffect(scene.load, []);
          return useScene();
        },
        { wrapper },
      );
      await act(async () => {});
      value = result.current[0];
    });

    // The end state proves nothing: a stale write is sometimes undone by the next render.
    it('should not write to the engine', () => {
      expect(scene.sdk.operations.updateValue).not.toHaveBeenCalled();
    });

    it('should return the loaded value', () => {
      expect(value).toMatchObject({ name: 'Castle', layout: scene.loaded.layout });
    });
  });

  describe('when the value is edited after the scene loaded', () => {
    beforeEach(async () => {
      scene.load();
      const { result } = renderHook(useScene, { wrapper });
      await act(async () => {
        const [value, setValue] = result.current;
        setValue({ ...value, name: 'Renamed' });
      });
    });

    it('should save the edit', () => {
      expect(scene.saved()).toMatchObject({ name: 'Renamed', layout: scene.loaded.layout });
    });
  });
});
