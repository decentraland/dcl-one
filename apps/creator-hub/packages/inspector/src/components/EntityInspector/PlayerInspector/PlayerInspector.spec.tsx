import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLinkedScene } from '../../../lib/sdk/test-linked-scene';
import type { SpawnPointController } from '../../../lib/renderer/types';
import type { SdkContextValue } from '../../../lib/sdk/context';
import { SdkContext } from '../../SdkProvider';
import PlayerInspector from './PlayerInspector';

const spawnPoints = {
  getSelectedIndex: () => null,
  getSelectedTarget: () => null,
  select: () => {},
  onSelectionChange: () => () => {},
  attachGizmo: () => {},
  detachGizmo: () => {},
  setPosition: () => {},
} as unknown as SpawnPointController;

const position = { x: 1, y: 0, z: 1 };
const cameraTarget = { x: 8, y: 1, z: 8 };

/** Lets the edit reach the data layer and its answer come back. */
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

describe('PlayerInspector', () => {
  let scene: Awaited<ReturnType<typeof createLinkedScene>>;

  const savedNames = () => scene.saved()?.spawnPoints?.map(({ name }) => name);
  /** Everything in the scene but its spawn points, which no edit here may change. */
  const savedSettings = () => ({ ...scene.saved(), spawnPoints: undefined });
  const loadedSettings = () => ({ ...scene.loaded, spawnPoints: undefined });

  const Panel = ({ onLayout }: { onLayout?: () => void }) => {
    // Layout effects run before the panel's own effects, as a message from the data layer that
    // lands right after the first render does.
    useLayoutEffect(() => onLayout?.(), []);
    return (
      <SdkContext.Provider value={{ sdk: scene.sdk } as never}>
        <PlayerInspector entity={scene.sdk.engine.PlayerEntity} />
      </SdkContext.Provider>
    );
  };

  beforeEach(async () => {
    scene = await createLinkedScene(
      {
        main: 'bin/index.js',
        display: { title: 'Castle' },
        scene: { parcels: ['0,0', '1,0', '0,1', '1,1'], base: '0,0' },
        spawnPoints: [
          { name: 'gate', default: true, position, cameraTarget },
          { name: 'tower', default: false, position, cameraTarget },
        ],
      },
      { renderer: { spawnPoints } as unknown as SdkContextValue['renderer'] },
    );
    vi.spyOn(scene.sdk.operations, 'updateValue');
  });

  afterEach(() => {
    cleanup();
    scene.dispose();
  });

  describe('when the scene loads between the first render and its effects', () => {
    beforeEach(async () => {
      render(<Panel onLayout={scene.load} />);
      await settle();
    });

    it('should not write to the engine', () => {
      expect(scene.sdk.operations.updateValue).not.toHaveBeenCalled();
    });

    it('should show the loaded spawn areas', () => {
      expect(screen.getByText('gate')).toBeTruthy();
      expect(screen.getByText('tower')).toBeTruthy();
    });
  });

  describe('when the scene loads after the panel is up', () => {
    let offeredEditsBeforeLoad: boolean;

    beforeEach(async () => {
      // Stops at the first write: an empty scene and the loaded one would replace each other forever.
      vi.mocked(scene.sdk.operations.updateValue).mockImplementation(() => {
        throw new Error('The panel wrote to the engine before any edit');
      });
      render(<Panel />);
      await settle();
      offeredEditsBeforeLoad = !!screen.queryByText('Add New Spawn Area');
      await act(async () => scene.load());
      await settle();
    });

    it('should offer no edits until then', () => {
      expect(offeredEditsBeforeLoad).toBe(false);
    });

    it('should not write to the engine', () => {
      expect(scene.sdk.operations.updateValue).not.toHaveBeenCalled();
    });

    it('should show the loaded spawn areas', () => {
      expect(screen.getByText('gate')).toBeTruthy();
      expect(screen.getByText('tower')).toBeTruthy();
    });
  });

  describe('when the spawn areas are edited', () => {
    beforeEach(async () => {
      scene.load();
      render(<Panel />);
      await settle();
    });

    it('should save an added area and nothing else', async () => {
      fireEvent.click(screen.getByText('Add New Spawn Area'));
      await settle();

      expect(savedNames()).toHaveLength(3);
      expect(savedSettings()).toEqual(loadedSettings());
    });

    it('should save a moved area and nothing else', async () => {
      fireEvent.click(screen.getByText('gate'));
      const x = document.querySelector('.SpawnAreaContainer input[type="number"]')!;
      fireEvent.focus(x);
      fireEvent.change(x, { target: { value: '5' } });
      await settle();

      expect(scene.saved()?.spawnPoints?.[0].position.x).toEqual({ $case: 'single', value: 5 });
      expect(savedSettings()).toEqual(loadedSettings());
    });

    it('should save a deleted area and nothing else', async () => {
      fireEvent.click(document.querySelectorAll('.MoreOptionsMenu button')[0]);
      fireEvent.click(screen.getByText('Delete'));
      await settle();

      expect(savedNames()).toEqual(['tower']);
      expect(savedSettings()).toEqual(loadedSettings());
    });

    it('should keep an undone edit undone', async () => {
      fireEvent.click(screen.getByText('Add New Spawn Area'));
      await settle();
      await act(async () => scene.writeFromHost(scene.loaded));
      await settle();

      expect(savedNames()).toEqual(['gate', 'tower']);
      expect(document.querySelectorAll('.SpawnAreaContainer')).toHaveLength(2);
    });
  });
});
