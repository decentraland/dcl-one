import {
  DEFAULT_GRASS,
  DEFAULT_HOLE_WALL,
  DEFAULT_LAYER_EDGE,
  NEW_TERRAIN_VARIATION,
} from '../../../lib/tools/terrain/codec';
import { NO_MASK } from '../../../lib/tools/terrain/masks';
import type { BrushMask } from '../../../lib/tools/terrain/masks';
import { NEW_SCATTER_MODEL } from '../../../lib/tools/terrain/session';
import type { TerrainMode, TerrainState } from '../../../lib/tools/terrain/session';

export type BudgetLevel = 'ok' | 'near' | 'over';

/**
 * How close the terrain is to what the scene may hold: near at 80% of the triangles, or when
 * textures or materials are over theirs, or the ground reaches 90% of the height limit.
 */
export const budgetLevel = (
  state: TerrainState,
): { level: BudgetLevel; total: number; share: number } => {
  const budget = Math.max(1, state.triangleBudget);
  const total = state.triangles + state.scatterTriangles + state.grassTriangles;
  const share = total / budget;
  const overOther =
    state.textures > state.textureBudget ||
    state.materials > state.materialBudget ||
    (state.maxHeight > 0 && state.highest >= state.maxHeight * 0.9);
  const level = share > 1 ? 'over' : share >= 0.8 || overOther ? 'near' : 'ok';
  return { level, total, share };
};

/** The one thing worth saying at the pointer right now, if anything. */
export const cursorText = (state: TerrainState): string | null => {
  const { brush } = state;
  if (state.adjusting === 'size') return `Size ${brush.radius.toFixed(1)} m`;
  if (state.adjusting === 'strength') return `Strength ${Math.round(brush.strength * 100)}%`;
  if (state.mode === 'water') {
    if (state.waterHover === null) return null;
    const level = `${state.waterHover.level.toFixed(2)} m · click`;
    return state.waterHover.open ? `Fills to the scene’s edge at ${level}` : `Fills to ${level}`;
  }
  if (state.mode === 'sculpt') {
    if (brush.kind === 'ramp')
      return state.rampStart ? 'Click the ramp’s end · Esc' : 'Click the ramp’s start';
    if (brush.kind === 'flatten' && state.flattenHeight !== null) {
      return `Flatten to ${state.flattenHeight.toFixed(2)} m`;
    }
  }
  if (brush.axis !== 'free' && state.mode !== 'generate')
    return `Along ${brush.axis.toUpperCase()}`;
  if (brush.lockPaint) return 'Locking ground · Shift unlocks';
  return null;
};

const masked = (mask: BrushMask | undefined) =>
  !!mask &&
  (mask.slopeMin !== NO_MASK.slopeMin ||
    mask.slopeMax !== NO_MASK.slopeMax ||
    mask.layers !== null);

const sameColor = (a: readonly number[], b: readonly number[]) => a.every((v, i) => v === b[i]);

/** The accessible name of a tool's "More settings" row: it says when a closed one hides a change. */
export const moreSettingsName = (changedOutOfSight: boolean) =>
  changedOutOfSight ? 'More settings, some changed' : 'More settings';

/**
 * Whether one of the tool's further settings differs from what a new terrain starts with, so
 * the closed "More settings" row can say that something out of sight is shaping the brush.
 */
export const hiddenSettingsChanged = (state: TerrainState, mode: TerrainMode): boolean => {
  const { brush } = state;
  const shared = brush.axis !== 'free' || brush.lockPaint;
  switch (mode) {
    case 'sculpt':
      return (
        shared ||
        masked(state.masks.sculpt) ||
        brush.falloff !== 'smooth' ||
        state.flattenHeight !== null ||
        !brush.holeFloor ||
        state.holeWall !== DEFAULT_HOLE_WALL ||
        brush.stampMode !== 'raise' ||
        brush.stampHeight !== 2 ||
        brush.stampRotation !== 0 ||
        brush.rotationJitter !== 0 ||
        brush.sizeJitter !== 0
      );
    case 'paint':
      return (
        shared ||
        masked(state.masks.paint) ||
        (brush.paintMode === 'tint' && brush.falloff !== 'smooth') ||
        state.variation.strength !== NEW_TERRAIN_VARIATION.strength ||
        state.variation.size !== NEW_TERRAIN_VARIATION.size ||
        state.layers.some(
          l =>
            l.edge !== DEFAULT_LAYER_EDGE ||
            !!l.rule ||
            !!l.cover ||
            !!l.color ||
            l.roughness !== undefined,
        )
      );
    case 'scatter': {
      const g = state.grass;
      return (
        shared ||
        masked(state.masks.scatter) ||
        g.height !== DEFAULT_GRASS.height ||
        g.budget !== DEFAULT_GRASS.budget ||
        g.avoidWater !== DEFAULT_GRASS.avoidWater ||
        !sameColor(g.color, DEFAULT_GRASS.color) ||
        Object.keys(g.layerColors ?? {}).length > 0 ||
        state.scatter.some(m =>
          (Object.keys(NEW_SCATTER_MODEL) as (keyof typeof NEW_SCATTER_MODEL)[]).some(
            key => m[key] !== NEW_SCATTER_MODEL[key],
          ),
        )
      );
    }
    default:
      return false;
  }
};
