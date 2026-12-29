import { createElement, useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import type { Transport } from '@dcl/ecs';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SdkContext } from '../../components/SdkProvider';
import { toSceneComponent } from '../../lib/data-layer/host/utils/component';
import { serializeEngine } from '../../lib/data-layer/host/utils/engine';
import { createInspectorEngine } from '../../lib/sdk/inspector-engine';
import { createOperations } from '../../lib/sdk/operations';
import type { SdkContextValue } from '../../lib/sdk/context';
import { useComponentValue } from './useComponentValue';

const loadedScene = toSceneComponent({
  main: 'bin/index.js',
  display: { title: 'Castle' },
  scene: { parcels: ['0,0', '1,0', '0,1', '1,1'], base: '0,0' },
  spawnPoints: [{ name: 'spawn1', default: true, position: { x: 1, y: 0, z: 1 } }],
});

describe('useComponentValue', () => {
  let sdk: SdkContextValue;
  let sceneMessage: Uint8Array;
  let updateValue: ReturnType<typeof vi.fn>;
  let wrapper: (props: { children: ReactNode }) => ReactNode;

  const readScene = () => sdk.components.Scene.getOrNull(sdk.engine.RootEntity);
  /** Loads the scene the way the data layer does: as a message, applied before this returns. */
  const loadScene = () => {
    const transport: Transport = { filter: () => true, send: async () => {} };
    sdk.engine.addTransport(transport);
    transport.onmessage!(sceneMessage);
    void sdk.engine.update(1);
  };

  beforeEach(async () => {
    const host = createInspectorEngine();
    host.components.Scene.createOrReplace(host.engine.RootEntity, loadedScene);
    await host.engine.update(1);
    sceneMessage = serializeEngine(host.engine);

    const inspector = createInspectorEngine();
    const operations = createOperations(inspector.engine);
    updateValue = vi.fn(operations.updateValue);
    sdk = {
      ...inspector,
      operations: { ...operations, updateValue },
    } as unknown as SdkContextValue;
    wrapper = ({ children }) =>
      createElement(SdkContext.Provider, { value: { sdk } as never }, children);
  });

  afterEach(() => {
    sdk.dispose();
  });

  describe('when the scene loads between the first render and its effects', () => {
    let value: unknown;

    beforeEach(async () => {
      const { result } = renderHook(
        () => {
          // Layout effects run before the hook's own effects, as a message from the data layer
          // that lands right after the first render does.
          useLayoutEffect(loadScene, []);
          return useComponentValue(sdk.engine.RootEntity, sdk.components.Scene);
        },
        { wrapper },
      );
      await act(async () => {});
      value = result.current[0];
    });

    // The end state proves nothing: a stale write is sometimes undone by the next render.
    it('should not write to the engine', () => {
      expect(updateValue).not.toHaveBeenCalled();
    });

    it('should return the loaded value', () => {
      expect(value).toMatchObject({ name: 'Castle', layout: loadedScene.layout });
    });
  });

  describe('when the value is edited after the scene loaded', () => {
    beforeEach(async () => {
      loadScene();
      const { result } = renderHook(
        () => useComponentValue(sdk.engine.RootEntity, sdk.components.Scene),
        { wrapper },
      );
      await act(async () => {
        const [value, setValue] = result.current;
        setValue({ ...value, name: 'Renamed' });
      });
    });

    it('should write the edit to the engine', () => {
      expect(readScene()).toMatchObject({ name: 'Renamed', layout: loadedScene.layout });
    });
  });
});
