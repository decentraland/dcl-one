import type { Entity, IEngine } from '@dcl/ecs';
import * as ecsComponents from '@dcl/ecs/dist/components';

import type { EditorComponents } from '../../sdk/components';
import { EditorComponentNames } from '../../sdk/components';
import { feededFileSystem } from '../client/feeded-local-fs';
import { createDataLayerHost } from '.';

const AUTOSAVE_INTERVAL_MS = 100;

// An id that the scene the tests open does not use.
const ADDED = 5000 as Entity;

type DataLayer = Awaited<ReturnType<typeof createDataLayerHost>>['rpcMethods'];
type Fs = Awaited<ReturnType<typeof feededFileSystem>>['fs'];

/** Holds the writes of `file` until the returned function is called. */
function holdWrites(fs: Fs, file: string) {
  const writeFile = fs.writeFile;
  let release!: () => void;
  const released = new Promise<void>(resolve => (release = resolve));
  fs.writeFile = async (path, content) => {
    if (path === file) await released;
    return writeFile(path, content);
  };
  return release;
}

describe('when an edit is undone', () => {
  let fs: Fs;
  let engine: IEngine;
  let dataLayer: DataLayer;
  let entity: Entity;

  /** Commits on the next timer, as an edit that comes from the inspector does. */
  const move = async (x: number) => {
    ecsComponents.Transform(engine).createOrReplace(entity, { position: { x, y: 0, z: 0 } });
    await engine.update(1);
  };
  const getX = () => ecsComponents.Transform(engine).getOrNull(entity)?.position.x;
  const commit = () => vi.advanceTimersByTimeAsync(0);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const undo = () => dataLayer.undo({}, {} as never);
  const redo = () => dataLayer.redo({}, {} as never);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    ({ fs } = await feededFileSystem());
    ({ rpcMethods: dataLayer, engine } = await createDataLayerHost(fs));
    vi.useFakeTimers();
    entity = engine.addEntity();
    await engine.update(1);
    await commit();
    await pass(AUTOSAVE_INTERVAL_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('and a delayed autosave ran between the edit and its commit', () => {
    beforeEach(async () => {
      await move(1);
      await commit();
      // Set before the delayed autosave that the next edit asks for, so it runs right before it.
      setTimeout(() => {
        ecsComponents.Transform(engine).create(ADDED);
        void move(3);
      }, AUTOSAVE_INTERVAL_MS);
      await move(2);
      await commit();
      await pass(AUTOSAVE_INTERVAL_MS);
      expect(getX()).toBe(3);
    });

    it('should go back to the value from before the edit', async () => {
      await undo();
      expect(getX()).toBe(2);
    });

    it('should remove what the edit added', async () => {
      expect(ecsComponents.Transform(engine).has(ADDED)).toBe(true);
      await undo();
      expect(ecsComponents.Transform(engine).has(ADDED)).toBe(false);
    });

    it('should put the edit back on redo', async () => {
      await undo();
      await redo();
      expect(getX()).toBe(3);
    });
  });

  describe('and it was made while an earlier edit was being saved', () => {
    it('should go back to the value from before the edit', async () => {
      await move(1);
      await commit();
      await pass(AUTOSAVE_INTERVAL_MS);
      const release = holdWrites(fs, 'scene.json');
      const Scene = engine.getComponent(EditorComponentNames.Scene) as EditorComponents['Scene'];
      Scene.createOrReplace(engine.RootEntity, { ...Scene.get(engine.RootEntity), name: 'Other' });
      await move(2);
      await commit();
      await move(3);
      release();
      await pass(AUTOSAVE_INTERVAL_MS);

      await undo();
      expect(getX()).toBe(2);
      await undo();
      expect(getX()).toBe(1);
    });
  });

  describe('and the edits before it were not saved yet', () => {
    it('should take back one edit at a time', async () => {
      const loaded = getX();
      await move(1);
      await commit();
      await move(2);
      await commit();
      await move(3);
      await commit();

      await undo();
      expect(getX()).toBe(2);
      await undo();
      expect(getX()).toBe(1);
      await undo();
      expect(getX()).toBe(loaded);
    });
  });

  describe('and it changed the same component more than once', () => {
    it('should go back to the value from before the first change, in one step', async () => {
      await move(1);
      await commit();
      await move(2);
      await move(3);
      await commit();

      await undo();
      expect(getX()).toBe(1);
      await redo();
      expect(getX()).toBe(3);
    });
  });

  describe('and it followed another undo', () => {
    it('should go back to the value that the first undo left', async () => {
      await move(1);
      await commit();
      await move(2);
      await commit();
      await undo();
      await move(5);
      await commit();

      await undo();
      expect(getX()).toBe(1);
    });
  });
});
