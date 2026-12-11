import type { TerrainState } from '../../../lib/tools/terrain/session';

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
    return state.waterHover === 'runs-off'
      ? 'Runs off here'
      : `Fills to ${state.waterHover.toFixed(2)} m`;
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
