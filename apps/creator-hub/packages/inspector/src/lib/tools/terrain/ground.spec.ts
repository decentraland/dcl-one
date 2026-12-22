import { vi } from 'vitest';

import type { ToolContext } from '../types';
import {
  DEFAULT_SETTINGS,
  chunkPath,
  encodeParcel,
  encodeSettings,
  SETTINGS_PATH,
  sourcePath,
} from './codec';
import { CELL_HOLE, TerrainField } from './field';
import { createTerrainGround } from './ground';
import { VISIBLE_LIFT } from './mesh';

const layout = {
  base: { x: 0, y: 0 },
  parcels: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
  ],
};

/** Saved terrain files: every height `height`. */
function savedFiles(height: number): Map<string, Uint8Array> {
  const field = new TerrainField(layout);
  field.heights.fill(height);
  const files = new Map<string, Uint8Array>([[SETTINGS_PATH, encodeSettings(DEFAULT_SETTINGS)]]);
  for (const parcel of layout.parcels) files.set(sourcePath(parcel), encodeParcel(field, parcel));
  return files;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('createTerrainGround', () => {
  let files: Map<string, Uint8Array>;
  let models: string[];
  let changed: (() => void) | null;
  let ctx: ToolContext;

  beforeEach(() => {
    files = savedFiles(2);
    models = [chunkPath({ x: 0, y: 0 }, 'aaaaaaaa'), 'assets/scene/tree.glb'];
    changed = null;
    ctx = {
      scene: {
        layout: async () => layout,
        query: async () => models.map((src, i) => ({ entity: 512 + i, value: { src } })),
        onChange: vi.fn((_components: string[], cb: () => void) => {
          changed = cb;
          return () => {
            changed = null;
          };
        }),
      },
      files: { read: async (path: string) => files.get(path) ?? null },
    } as unknown as ToolContext;
  });

  describe('when the terrain is loaded', () => {
    it('should stand items on the surface of parcels that have a baked chunk', async () => {
      const ground = createTerrainGround(ctx);
      await settle();
      expect(ground.heightAt(8, 8)).toBeCloseTo(2 + VISIBLE_LIFT, 2);
      expect(ground.heightAt(24, 8)).toBeNull();
      expect(ground.heightAt(-4, 8)).toBeNull();
      ground.dispose();
    });

    it('should find where a pointer ray meets the surface', async () => {
      const ground = createTerrainGround(ctx);
      await settle();
      const hit = ground.raycast({
        origin: { x: 8, y: 20, z: 8 },
        direction: { x: 0, y: -1, z: 0 },
      });
      expect(hit?.x).toBeCloseTo(8);
      expect(hit?.y).toBeCloseTo(2 + VISIBLE_LIFT, 1);
      expect(
        ground.raycast({ origin: { x: 24, y: 20, z: 8 }, direction: { x: 0, y: -1, z: 0 } }),
      ).toBeNull();
      ground.dispose();
    });
  });

  describe('when a hole is cut in it', () => {
    it('should have no ground there, and tell the hole from a parcel without ground', async () => {
      const field = new TerrainField(layout);
      field.heights.fill(2);
      field.flags.fill(CELL_HOLE);
      for (const parcel of layout.parcels) {
        files.set(sourcePath(parcel), encodeParcel(field, parcel));
      }
      const ground = createTerrainGround(ctx);
      await settle();
      expect(ground.heightAt(8, 8)).toBeNull();
      expect(ground.hasHole!(8, 8)).toBe(true);
      expect(ground.hasHole!(24, 8)).toBe(false);
      ground.dispose();
    });
  });

  describe('when the scene has no terrain chunks', () => {
    it('should give no ground', async () => {
      models = ['assets/scene/tree.glb'];
      const ground = createTerrainGround(ctx);
      await settle();
      expect(ground.heightAt(8, 8)).toBeNull();
      ground.dispose();
    });
  });

  describe('when the terrain changes', () => {
    it('should read the saved files again', async () => {
      const ground = createTerrainGround(ctx);
      await settle();
      files = savedFiles(5);
      models.push(chunkPath({ x: 1, y: 0 }, 'bbbbbbbb'));
      changed?.();
      await settle();
      expect(ground.heightAt(8, 8)).toBeCloseTo(5 + VISIBLE_LIFT, 2);
      expect(ground.heightAt(24, 8)).toBeCloseTo(5 + VISIBLE_LIFT, 2);
      ground.dispose();
      expect(changed).toBeNull();
    });
  });
});
