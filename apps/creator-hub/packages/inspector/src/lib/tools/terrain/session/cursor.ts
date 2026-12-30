import type { ToolOverlayShape } from '../../../renderer/types';
import type { TerrainField } from '../field';
import { t } from '../../../i18n';
import { CELL_HOLE } from '../field';
import { halfWeightRadius } from '../brush';
import { effectiveLayerAt, slopeAt } from '../effective';
import {
  floodRegion,
  levelFromSpill,
  openWaterLevel,
  spillMap,
  vertexAt,
  waterBorder,
  waterOutline,
} from '../water';
import { copiesNear } from '../scatter';
import type { SculptKind, TerrainState } from './state';
import {
  COPY_MARKER_SEGMENTS,
  CURSOR_SEGMENTS,
  CURSOR_COLOR,
  INNER_RING_COLOR,
  TARGET_COLOR,
  COPY_COLOR,
  LOCK_COLOR,
  GUIDE_REACH,
  NO_TERRAIN_HINT,
  RUNOFF_COLOR,
  OUTLINE_LIFT,
  MAX_COPY_MARKERS,
  heightsHash,
} from './state';
import type { Shared } from './shared';

/** The terrain session's the brush cursor and its guides. */
export function installCursor(shared: Shared): void {
  const { ctx } = shared;

  /** The sculpt brush the modifier keys make of the chosen one: Ctrl smooths, Shift inverts. */
  const sculptKind = (): SculptKind => {
    if (shared.modifiers.ctrl) return 'smooth';
    const kind = shared.state.brush.kind;
    if (shared.modifiers.shift && kind === 'raise') return 'lower';
    if (shared.modifiers.shift && kind === 'lower') return 'raise';
    return kind;
  };

  const ring = (
    center: { x: number; z: number },
    radius: number,
    color: [number, number, number],
    height?: number,
    segments = CURSOR_SEGMENTS,
  ): ToolOverlayShape => {
    const points = [];
    for (let i = 0; i <= segments; i++) {
      const angle = (i / segments) * Math.PI * 2;
      const x = center.x + Math.cos(angle) * radius;
      const z = center.z + Math.sin(angle) * radius;
      points.push({ x, y: (height ?? shared.field!.sample(x, z)) + 0.05, z });
    }
    return { kind: 'polyline', points, color };
  };

  const line = (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
    color: [number, number, number],
  ): ToolOverlayShape => ({
    kind: 'polyline',
    points: [
      { x: from.x, y: from.y + 0.05, z: from.z },
      { x: to.x, y: to.y + 0.05, z: to.z },
    ],
    color,
  });

  /** Every vertex's spill height, for the field as it was when worked out. */
  let spillCache: { field: TerrainField; hash: number; map: Float32Array } | null = null;

  /** The last hovered pool, reused while the pointer stays inside it. */
  let shore: ReturnType<Shared['waterAt']> = null;

  const waterAt: Shared['waterAt'] = point => {
    if (!shared.field) return null;
    // The ground the water is baked over, which a layer's cover may lift.
    const field = shared.bakedNow();
    const hash = heightsHash(field.heights);
    if (!spillCache || spillCache.field !== field || spillCache.hash !== hash) {
      spillCache = { field, hash, map: spillMap(field) };
      shore = null;
    }
    const index = vertexAt(field, point.x, point.z);
    if (index < 0) return null;
    const held = levelFromSpill(field, spillCache.map, index);
    const level = held ?? openWaterLevel(field, index);
    if (level === null) return null;
    const open = held === null;
    if (
      shore &&
      shore.open === open &&
      shore.region[index] === 1 &&
      Math.abs(shore.level - level) < 1e-4
    ) {
      return shore;
    }
    const region = floodRegion(field, { x: point.x, z: point.z, level });
    const lines = waterOutline(field, region, level);
    if (open) lines.push(...waterBorder(field, region));
    shore = { level, open, region, lines };
    return shore;
  };

  /** The highest water over each vertex, for the ground and the bodies as they were then. */
  let covered: { hash: number; field: TerrainField; water: unknown; levels: Float32Array } | null =
    null;

  const waterOver = (point: { x: number; z: number }): number => {
    const { water } = shared.settings;
    if (!shared.field || water.length === 0) return -Infinity;
    const field = shared.bakedNow();
    const hash = heightsHash(field.heights);
    if (covered?.hash !== hash || covered.field !== field || covered.water !== water) {
      const levels = new Float32Array(field.heights.length).fill(-Infinity);
      for (const body of water) {
        const region = floodRegion(field, body);
        for (let i = 0; i < region.length; i++) {
          if (region[i] && body.level > levels[i]) levels[i] = body.level;
        }
      }
      covered = { hash, field, water, levels };
    }
    const index = vertexAt(field, point.x, point.z);
    return index < 0 ? -Infinity : covered.levels[index];
  };

  const waterBlock: Shared['waterBlock'] = (point, water, from = point) => {
    if (shared.bareParcelAt(point)) return NO_TERRAIN_HINT;
    if (!water) return t('No room for water here: the ground is at the scene’s height limit.');
    const over = waterOver(from);
    // Open water spreads over all the lower ground, so under or over other water it makes a
    // second sheet. A hollow may still be filled higher than the water in it.
    const again = water.open ? over > -Infinity : over >= water.level - 0.01;
    return again
      ? t('This water is already here. Change its level or look in More settings.')
      : null;
  };

  const drawCursor = () => {
    if (!ctx.surface) return;
    const showHover = (waterHover: TerrainState['waterHover']) => {
      const now = shared.state.waterHover;
      if (now?.level !== waterHover?.level || now?.open !== waterHover?.open)
        shared.setState({ waterHover });
    };
    if (
      !shared.field ||
      !shared.hit ||
      shared.state.status !== 'ready' ||
      shared.state.mode === 'generate'
    ) {
      ctx.surface.setOverlay('terrain:cursor', null);
      showHover(null);
      return;
    }
    if (shared.state.mode !== 'water') showHover(null);
    const { radius, falloff } = shared.state.brush;
    const shapes: ToolOverlayShape[] = [];
    if (shared.adjust) {
      // The ring stays where B went down: size follows the pointer, strength fills it in.
      const s = shared.state.brush.strength;
      const glow: [number, number, number] = [0.35 + 0.65 * s, 0.35 + 0.65 * s, 0.35 + 0.65 * s];
      shapes.push(
        ring(shared.adjust.center, radius, shared.adjust.kind === 'size' ? CURSOR_COLOR : glow),
      );
      if (shared.adjust.kind === 'strength')
        shapes.push(ring(shared.adjust.center, radius * s, glow));
      ctx.surface.setOverlay('terrain:cursor', shapes);
      return;
    }
    if (shared.state.mode !== 'water' && shared.state.brush.axis !== 'free')
      shapes.push(...axisGuide());
    if (shared.state.brush.lockPaint && shared.state.mode !== 'water') {
      shapes.push(ring(shared.hit, radius, shared.modifiers.shift ? COPY_COLOR : LOCK_COLOR));
      ctx.surface.setOverlay('terrain:cursor', shapes);
      return;
    }
    switch (shared.state.mode) {
      case 'sculpt': {
        const kind = sculptKind();
        if (kind === 'ramp') {
          const start = shared.state.rampStart;
          if (!start) {
            shapes.push(
              ring(shared.hit, radius, CURSOR_COLOR),
              ring(shared.hit, 0.25, TARGET_COLOR),
            );
            break;
          }
          // The ramp's centre and side lines, from its start to the pointer.
          const dx = shared.hit.x - start.x;
          const dz = shared.hit.z - start.z;
          const length = Math.hypot(dx, dz) || 1;
          const side = { x: (-dz / length) * radius, z: (dx / length) * radius };
          shapes.push(line(start, shared.hit, TARGET_COLOR));
          for (const sign of [-1, 1]) {
            shapes.push(
              line(
                { x: start.x + side.x * sign, y: start.y, z: start.z + side.z * sign },
                {
                  x: shared.hit.x + side.x * sign,
                  y: shared.hit.y,
                  z: shared.hit.z + side.z * sign,
                },
                CURSOR_COLOR,
              ),
            );
          }
          shapes.push(ring(start, 0.25, TARGET_COLOR, start.y));
          break;
        }
        if (kind === 'holes') {
          shapes.push(
            ring(shared.hit, radius, shared.modifiers.shift ? CURSOR_COLOR : RUNOFF_COLOR),
          );
          break;
        }
        if (kind === 'stamp') {
          // The stamp's square, turned as it will press.
          const angle = (shared.state.brush.stampRotation * Math.PI) / 180;
          const corners = [0, 1, 2, 3, 4].map(i => {
            const a = angle + Math.PI / 4 + (i * Math.PI) / 2;
            const x = shared.hit!.x + Math.cos(a) * radius * Math.SQRT2;
            const z = shared.hit!.z + Math.sin(a) * radius * Math.SQRT2;
            return { x, y: shared.field!.sample(x, z) + 0.05, z };
          });
          shapes.push({ kind: 'polyline', points: corners, color: CURSOR_COLOR });
          shapes.push(ring(shared.hit, radius, INNER_RING_COLOR));
          const north = {
            x: shared.hit.x - Math.sin(angle) * radius,
            z: shared.hit.z + Math.cos(angle) * radius,
          };
          shapes.push(
            line(shared.hit, { ...north, y: shared.field.sample(north.x, north.z) }, TARGET_COLOR),
          );
          break;
        }
        shapes.push(ring(shared.hit, radius, CURSOR_COLOR));
        shapes.push(ring(shared.hit, halfWeightRadius(falloff, radius), INNER_RING_COLOR));
        if (kind === 'flatten') {
          const target =
            shared.state.flattenHeight ??
            (shared.stroking ? shared.flattenTarget : shared.hit.y) ??
            shared.hit.y;
          shapes.push(ring(shared.hit, radius * 0.6, TARGET_COLOR, target));
          shapes.push(line(shared.hit, { ...shared.hit, y: target }, TARGET_COLOR));
        }
        break;
      }
      case 'paint': {
        const mode = shared.state.brush.paintMode;
        const color: [number, number, number] =
          mode === 'tint' && !shared.modifiers.shift
            ? (shared.state.brush.tint.map(c => c / 255) as [number, number, number])
            : CURSOR_COLOR;
        shapes.push(ring(shared.hit, radius, color));
        if (mode === 'tint')
          shapes.push(ring(shared.hit, halfWeightRadius(falloff, radius), INNER_RING_COLOR));
        break;
      }
      case 'biome':
        shapes.push(
          ring(shared.hit, radius, shared.modifiers.shift ? [1, 0.4, 0.3] : CURSOR_COLOR),
        );
        break;
      case 'scatter': {
        const erasing = shared.modifiers.shift || shared.state.brush.erase;
        shapes.push(ring(shared.hit, radius, erasing ? [1, 0.4, 0.3] : CURSOR_COLOR));
        if (shared.state.brush.scatterMode === 'grass') break;
        const inBrush = new Set(shared.brushModels());
        const near = copiesNear(shared.field, shared.scatterCopies, shared.hit, radius * 1.5).slice(
          0,
          MAX_COPY_MARKERS,
        );
        for (const copy of near) {
          if (inBrush.has(copy.model)) {
            shapes.push(ring(copy, 0.15, COPY_COLOR, undefined, COPY_MARKER_SEGMENTS));
          }
        }
        break;
      }
      case 'water': {
        const found = waterAt(shared.hit);
        const water = waterBlock(shared.hit, found) === null ? found : null;
        if (water) {
          const y = water.level + OUTLINE_LIFT;
          for (const points of water.lines) {
            shapes.push({
              kind: 'polyline',
              points: points.map(p => ({ x: p.x, y, z: p.z })),
              color: TARGET_COLOR,
            });
          }
          shapes.push(ring(shared.hit, 0.15, TARGET_COLOR));
        } else {
          shapes.push(ring(shared.hit, 0.5, RUNOFF_COLOR), ring(shared.hit, 0.15, RUNOFF_COLOR));
        }
        showHover(water ? { level: Math.round(water.level * 100) / 100, open: water.open } : null);
        break;
      }
    }
    ctx.surface.setOverlay('terrain:cursor', shapes);
  };

  /** A point kept on the line the axis lock draws through the stroke's start. */
  const onAxis = (point: { x: number; y: number; z: number }) => {
    const axis = shared.state.brush.axis;
    if (!shared.field || !shared.strokeStart || axis === 'free') return point;
    const x = axis === 'x' ? point.x : shared.strokeStart.x;
    const z = axis === 'z' ? point.z : shared.strokeStart.z;
    return { x, y: shared.field.sample(x, z), z };
  };

  /** The axis lock's guide line, through the stroke's start or the pointer. */
  const axisGuide = (): ToolOverlayShape[] => {
    const through = shared.strokeStart ?? shared.hit;
    if (!shared.field || !through) return [];
    const points = [];
    for (let i = -16; i <= 16; i++) {
      const d = (i / 16) * GUIDE_REACH;
      const x = shared.state.brush.axis === 'x' ? through.x + d : through.x;
      const z = shared.state.brush.axis === 'z' ? through.z + d : through.z;
      if (!shared.field.containsPoint(x, z)) continue;
      points.push({ x, y: shared.field.sample(x, z) + 0.06, z });
    }
    return points.length > 1 ? [{ kind: 'polyline', points, color: TARGET_COLOR }] : [];
  };

  /** What the readout says about a point: height, slope and the layer drawn there. */
  const readoutAt = (point: { x: number; y: number; z: number }) => {
    if (!shared.field) return null;
    const col = Math.min(
      shared.field.cellColumns - 1,
      Math.max(0, Math.floor((point.x - shared.field.xOf(0)) / shared.field.cellSize)),
    );
    const row = Math.min(
      shared.field.cellRows - 1,
      Math.max(0, Math.floor((point.z - shared.field.zOf(0)) / shared.field.cellSize)),
    );
    const layer = effectiveLayerAt(shared.field, shared.settings.layers, col, row);
    const hole = shared.field.hasFlagAt(point.x, point.z, CELL_HOLE);
    return {
      height: Math.round(point.y * 100) / 100,
      slope: Math.round(slopeAt(shared.field, point.x, point.z)),
      layer: hole ? t('Hole') : (shared.settings.layers[layer]?.name ?? ''),
    };
  };

  Object.assign(shared, {
    sculptKind,
    waterAt,
    waterBlock,
    drawCursor,
    onAxis,
    readoutAt,
  } satisfies Partial<Shared>);
}
