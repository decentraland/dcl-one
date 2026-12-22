import type { GroundRay } from '../../logic/ground';
import type { ToolContext, ToolGround } from '../types';
import type { Coords } from './field';
import { CELL_HOLE, PARCEL_SIZE, TerrainField, parcelKey } from './field';
import { bakeField } from './bake';
import { VISIBLE_LIFT } from './mesh';
import { raycastTerrain } from './ray';
import {
  SETTINGS_PATH,
  decodeParcelInto,
  decodeSettings,
  parcelOfChunkPath,
  sourcePath,
} from './codec';

const GLTF = 'core::GltfContainer';

/**
 * The terrain as ground for placing items: its visible surface on the parcels that have a
 * baked chunk. Read from the saved files, and read again after any change to the scene's
 * models, which every terrain edit and its undo make.
 */
export function createTerrainGround(ctx: ToolContext): ToolGround {
  let field: TerrainField | null = null;
  let parcels = new Set<string>();
  let disposed = false;
  let loading: Promise<void> | null = null;
  let stale = false;

  const load = async () => {
    const found = new Set<string>();
    for (const { value } of await ctx.scene.query<{ src?: string }>(GLTF)) {
      const parcel = value.src ? parcelOfChunkPath(value.src) : null;
      if (parcel) found.add(parcelKey(parcel));
    }
    if (found.size === 0) {
      field = null;
      parcels = found;
      return;
    }
    const layout = await ctx.scene.layout();
    const settings = decodeSettings(await ctx.files.read(SETTINGS_PATH));
    const next = new TerrainField(layout, settings.edges, settings.cellSize);
    await Promise.all(
      layout.parcels.map(async (parcel: Coords) => {
        const bytes = await ctx.files.read(sourcePath(parcel));
        if (!bytes) return;
        try {
          decodeParcelInto(next, parcel, bytes);
        } catch {
          // A parcel that can't be read stays flat, as the bake draws it.
        }
      }),
    );
    // Items stand on the ground as baked: covers lift it, holes leave nothing to stand on.
    field = bakeField(next, settings);
    parcels = found;
  };

  /** Load now, or once more after the load in flight when the scene changed meanwhile. */
  const refresh = () => {
    if (disposed) return;
    if (loading) {
      stale = true;
      return;
    }
    loading = load()
      .catch(() => {
        field = null;
      })
      .finally(() => {
        loading = null;
        if (stale) {
          stale = false;
          refresh();
        }
      });
  };

  const unsubscribe = ctx.scene.onChange([GLTF], refresh);
  refresh();

  /** Whether a baked parcel covers the point, with ground or with a hole in it. */
  const onParcel = (x: number, z: number) => {
    if (!field || !field.containsPoint(x, z)) return false;
    const base = field.layout.base;
    const key = parcelKey({
      x: Math.floor(x / PARCEL_SIZE) + base.x,
      y: Math.floor(z / PARCEL_SIZE) + base.y,
    });
    return parcels.has(key);
  };
  const inHole = (x: number, z: number) => !!field?.hasFlagAt(x, z, CELL_HOLE);
  const onTerrain = (x: number, z: number) => onParcel(x, z) && !inHole(x, z);

  return {
    heightAt(x, z) {
      if (!field || !onTerrain(x, z)) return null;
      return field.sample(x, z) + VISIBLE_LIFT;
    },
    hasHole: (x, z) => onParcel(x, z) && inHole(x, z),
    raycast(ray: GroundRay) {
      if (!field) return null;
      const lifted = { ...ray, origin: { ...ray.origin, y: ray.origin.y - VISIBLE_LIFT } };
      const hit = raycastTerrain(field, lifted);
      if (!hit || !onTerrain(hit.x, hit.z)) return null;
      return { x: hit.x, y: hit.y + VISIBLE_LIFT, z: hit.z };
    },
    dispose() {
      disposed = true;
      unsubscribe();
    },
  };
}
