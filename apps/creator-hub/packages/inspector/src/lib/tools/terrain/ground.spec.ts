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
import { CELL_HOLE, CELL_OPEN, TerrainField } from './field';
import { createTerrainGround } from './ground';
import { HOLE_BACKING_DEPTH, VISIBLE_LIFT } from './mesh';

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
    const cut = (flags: number) => {
      const field = new TerrainField(layout);
      field.heights.fill(2);
      // The hole covers 4 to 12 m both ways.
      for (let row = 0; row < field.cellRows; row++) {
        for (let col = 0; col < field.cellColumns; col++) {
          const [x, z] = [field.xOf(col), field.zOf(row)];
          if (x >= 4 && x < 12 && z >= 4 && z < 12) field.flags[field.cellIndex(col, row)] = flags;
        }
      }
      for (const parcel of layout.parcels) {
        files.set(sourcePath(parcel), encodeParcel(field, parcel));
      }
    };
    const down = (x: number, dx = 0) => ({
      origin: { x, y: 10, z: 8 },
      direction: { x: dx, y: -1, z: 0 },
    });

    it('should give the dark floor the creator sees in it, and where a ray meets it', async () => {
      cut(CELL_HOLE);
      const ground = createTerrainGround(ctx);
      await settle();
      const depth = Math.max(DEFAULT_SETTINGS.holeWall, HOLE_BACKING_DEPTH);
      const floor = 2 + VISIBLE_LIFT - depth;
      expect(ground.holeFloorAt!(8, 8)).toBeCloseTo(floor, 2);
      expect(ground.holeFloorAt!(2, 8)).toBeNull();
      expect(ground.raycastHole!(down(8))?.y).toBeCloseTo(floor, 2);
      expect(ground.raycastHole!(down(2))).toBeNull();
      // Into the hole's side, under the ground beside it.
      expect(ground.raycastHole!(down(3, 1))).toBeNull();
      ground.dispose();
    });

    it('should give no floor in a hole cut open', async () => {
      cut(CELL_HOLE | CELL_OPEN);
      const ground = createTerrainGround(ctx);
      await settle();
      expect(ground.hasHole!(8, 8)).toBe(true);
      expect(ground.holeFloorAt!(8, 8)).toBeNull();
      expect(ground.raycastHole!(down(8))).toBeNull();
      ground.dispose();
    });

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
