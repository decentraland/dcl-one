import type { EcsEdit } from '../../types';
import type { Coords } from '../field';
import { CELL_LOCK, parcelKey } from '../field';
import type { Brush } from '../brush';
import {
  applyBrush,
  applyCellFlag,
  applyHoles,
  applyGrass,
  applyPaint,
  applyRamp,
  applyTint,
} from '../brush';
import { perfMeasure, perfNow } from '../perf';
import type { WaterBody } from '../codec';
import type { StrokeMask } from '../masks';
import { NO_MASK, strokeMask } from '../masks';
import { applyStamp, isPresetStamp, presetStamp } from '../stamps';
import type { GreyImage } from '../generate';
import { eraseCopies } from '../scatter';
import { keepWet, vertexAt } from '../water';
import { forgetMoves } from './water-points';
import { SETTINGS_PATH, encodeSettings } from '../codec';
import {
  MAX_SUBSTEPS,
  MAX_STEP_SECONDS,
  AUTO_LAYER,
  MIN_BRUSH_RADIUS,
  freshId,
  scatterKey,
} from './state';
import type { Shared, SaveWhat } from './shared';

/** The terrain session's brush strokes: applying the brush frame by frame and saving the result. */
export function installStroke(shared: Shared): void {
  let stampBase = 0;

  /** Where the brush last went down this stroke, which the next frame continues from. */
  shared.lastApplied = null;

  /**
   * One dab of the biome brush: its layer, its grass and its models together; Shift takes
   * the grass and the biome's copies away and leaves the paint.
   */
  const applyBiome = (
    at: { x: number; z: number },
    dt: number,
    biome: NonNullable<Shared['strokeBiome']>,
    mask: StrokeMask,
  ): Coords[] => {
    if (!shared.field) return [];
    const { radius, strength, falloff } = shared.state.brush;
    const changed = new Map<string, Coords>();
    const add = (parcels: Coords[]) => {
      for (const parcel of parcels) changed.set(parcelKey(parcel), parcel);
    };
    const indices = biome.picks.map(p => p.index);
    if (shared.modifiers.shift) {
      const unlocked = (x: number, z: number) => !shared.field!.hasFlagAt(x, z, CELL_LOCK);
      const erased = eraseCopies(
        shared.field,
        shared.scatterCopies,
        at,
        radius,
        new Set(indices),
        unlocked,
      );
      shared.noteScatter(erased, indices);
      add(erased);
      if (biome.grass)
        add(applyGrass(shared.field, at, { radius, strength, falloff }, false, dt, mask.cell));
      return [...changed.values()];
    }
    add(applyPaint(shared.field, at, radius, biome.layer, mask.cell));
    if (biome.grass)
      add(applyGrass(shared.field, at, { radius, strength, falloff }, true, dt, mask.cell));
    const models = biome.picks
      .filter(p => shared.settings.scatter[p.index])
      .map(p => ({
        index: p.index,
        model: {
          ...shared.settings.scatter[p.index],
          weight: p.weight,
          ...(p.scale && { scaleMin: p.scale[0], scaleMax: p.scale[1] }),
        },
      }));
    if (models.length > 0) {
      const placed = shared.placeCopies(at, dt, models, mask);
      shared.noteScatter(placed, indices);
      add(placed);
    }
    return [...changed.values()];
  };

  /** Apply the stroke's brush once at a point, for `dt` seconds; the parcels it changed. */
  const applyAt = (at: { x: number; z: number }, dt: number): Coords[] => {
    if (!shared.field) return [];
    const { radius, strength, falloff, layer } = shared.state.brush;
    const mask = shared.strokeMasks ?? strokeMask(shared.field, NO_MASK);
    let changed: Coords[] = [];
    if (shared.strokeLocks) {
      changed = applyCellFlag(shared.field, at, radius, CELL_LOCK, !shared.modifiers.shift);
      if (changed.length > 0) shared.drawLocks();
    } else if (shared.strokeMode === 'paint') {
      const mode = shared.state.brush.paintMode;
      if (mode === 'tint') {
        const tint = shared.modifiers.shift ? null : shared.state.brush.tint;
        changed = applyTint(shared.field, at, { radius, strength, falloff }, tint, dt, mask.vertex);
      } else {
        const paint = shared.modifiers.shift ? 0 : layer === AUTO_LAYER ? null : layer;
        changed = applyPaint(shared.field, at, radius, paint, mask.cell);
      }
    } else if (shared.strokeMode === 'scatter' && shared.state.brush.scatterMode === 'grass') {
      changed = applyGrass(
        shared.field,
        at,
        { radius, strength, falloff },
        !shared.modifiers.shift,
        dt,
        mask.cell,
      );
    } else if (shared.strokeMode === 'scatter') {
      const indices = shared.brushModels();
      if (shared.modifiers.shift || shared.state.brush.erase) {
        // Erasing takes every copy of the ticked models under the brush, whatever the
        // masks for placing say (a lake bed outside the layer mask, say), except where
        // the ground is locked.
        const unlocked = (x: number, z: number) => !shared.field!.hasFlagAt(x, z, CELL_LOCK);
        changed = eraseCopies(
          shared.field,
          shared.scatterCopies,
          at,
          radius,
          new Set(indices),
          unlocked,
        );
      } else {
        changed = shared.placeCopies(
          at,
          dt,
          indices.map(index => ({ index, model: shared.settings.scatter[index] })),
          mask,
        );
      }
      shared.noteScatter(changed, indices);
    } else if (shared.strokeMode === 'biome' && shared.strokeBiome) {
      changed = applyBiome(at, dt, shared.strokeBiome, mask);
    } else if (shared.sculptKind() === 'holes') {
      const cut = !shared.modifiers.shift;
      changed = applyHoles(shared.field, at, radius, cut, shared.state.brush.holeFloor, mask.cell);
    } else if (shared.sculptKind() === 'stamp') {
      changed = pressStamp(at, mask);
    } else {
      const brush: Brush = {
        kind: shared.sculptKind() as Brush['kind'],
        radius,
        strength,
        falloff,
        target: shared.flattenTarget,
      };
      changed = applyBrush(shared.field, brush, at, dt, mask.vertex);
    }
    return changed;
  };

  const step = () => {
    if (!shared.stroking || shared.disposed) return;
    const stepStart = perfNow();
    // The frame's own timestamp can precede the press, so time steps on one clock.
    const now = performance.now();
    const dt = Math.min(MAX_STEP_SECONDS, Math.max(0, now - shared.lastFrame) / 1000);
    shared.lastFrame = now;
    if (shared.field && shared.hit) {
      // A fast drag moves the pointer several brush widths a frame: lay the brush down
      // along the way, so the stroke stays one line instead of a row of dabs. Stamps keep
      // their own spacing; scatter dabs half a brush width apart.
      const spreads =
        shared.strokeLocks || shared.strokeMode !== 'sculpt' || shared.sculptKind() !== 'stamp';
      const from = spreads && shared.lastApplied ? shared.lastApplied : shared.hit;
      const spacing = Math.max(
        shared.field.cellSize,
        shared.state.brush.radius *
          (shared.strokeMode === 'scatter' || shared.strokeMode === 'biome' ? 0.5 : 0.25),
      );
      const steps = Math.min(
        MAX_SUBSTEPS,
        Math.max(1, Math.ceil(Math.hypot(shared.hit.x - from.x, shared.hit.z - from.z) / spacing)),
      );
      const changed = new Map<string, Coords>();
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const at = {
          x: from.x + (shared.hit.x - from.x) * t,
          z: from.z + (shared.hit.z - from.z) * t,
        };
        for (const parcel of applyAt(at, dt / steps)) changed.set(parcelKey(parcel), parcel);
      }
      shared.lastApplied = { x: shared.hit.x, z: shared.hit.z };
      const list = [...changed.values()];
      // Placing or erasing copies leaves the field as it was.
      const copiesOnly =
        shared.strokeMode === 'scatter' &&
        shared.state.brush.scatterMode !== 'grass' &&
        !shared.strokeLocks;
      shared.touch(list, !copiesOnly);
      for (const parcel of list) shared.strokeDirty.set(parcelKey(parcel), parcel);
      if (
        shared.strokeLocks ||
        (shared.strokeMode === 'scatter' && shared.state.brush.scatterMode === 'grass')
      ) {
        // Neither changes the ground's look; the grass appears when the stroke is saved.
      } else if (shared.strokeMode !== 'scatter') {
        if (shared.modelPreview()) shared.queueModelPreview(list);
        else shared.drawPreview(list);
        if (
          shared.strokeMode === 'biome' &&
          shared.strokeInstanced &&
          shared.frameScatter.size > 0
        ) {
          shared.showLiveScatter(shared.frameScatter.values());
        }
      } else if (list.length > 0) {
        if (shared.strokeInstanced && shared.frameScatter.size > 0)
          shared.showLiveScatter(shared.frameScatter.values());
        shared.showCountsSoon();
      }
      shared.frameScatter.clear();
      shared.hit = { ...shared.hit, y: shared.field.sample(shared.hit.x, shared.hit.z) };
      shared.drawCursor();
    }
    perfMeasure('step', stepStart);
    shared.frame = requestAnimationFrame(step);
  };

  shared.flattenTarget = undefined;

  const endStroke = () => {
    if (!shared.stroking) return;
    shared.stroking = false;
    shared.strokeStart = null;
    cancelAnimationFrame(shared.frame);
    const parcels = [...shared.strokeDirty.values()];
    shared.strokeDirty.clear();
    const pairs = [...shared.strokeScatter.values()];
    shared.strokeScatter.clear();
    shared.frameScatter.clear();
    const tooWide = shared.strokeTooWide;
    shared.strokeTooWide = null;
    if (parcels.length === 0) {
      if (tooWide && (shared.strokeMode === 'scatter' || shared.strokeMode === 'biome')) {
        shared.setState({
          hint: `${tooWide.name} is too wide to stand here: a copy must stay inside the scene, and this one reaches ${tooWide.reach.toFixed(1)} m from its middle. Paint nearer the middle of the scene or lower its smallest size.`,
        });
      }
      return;
    }
    // Scatter, grass and locks leave the ground's models as they are.
    const keepsGround = shared.strokeMode === 'scatter' || shared.strokeLocks;
    const grass = shared.strokeMode === 'scatter' && shared.state.brush.scatterMode === 'grass';
    const releasedAt = perfNow();
    const biome = shared.strokeMode === 'biome';
    const scatterModels = new Map<string, Set<number>>();
    for (const { parcel, index } of pairs) {
      const key = parcelKey(parcel);
      scatterModels.set(key, (scatterModels.get(key) ?? new Set()).add(index));
    }
    const liveKeys = pairs
      .map(
        ({ parcel, index }) =>
          shared.settings.scatter[index] && scatterKey(parcel, shared.settings.scatter[index].id),
      )
      .filter((key): key is string => !!key && shared.liveScatter.has(key));
    const what: SaveWhat = keepsGround
      ? {
          ground: false,
          source: grass || shared.strokeLocks,
          water: false,
          scatter: !grass && !shared.strokeLocks,
          ...(!grass && !shared.strokeLocks ? { scatterModels } : {}),
        }
      : {};
    // Frozen now: the creator may start the next stroke before this one is saved.
    const snapshot =
      shared.field && shared.root !== null ? shared.snapshotSave(parcels, what) : undefined;
    void shared.enqueue(async () => {
      const saved = await shared.saveParcels(parcels, what, snapshot);
      if (shared.modelPreview() && !keepsGround) shared.modelDirty.clear();
      await shared.commit(saved);
      if (liveKeys.length > 0) shared.handOverScatter(liveKeys);
      if (keepsGround) shared.showLists();
      else if (shared.modelPreview()) await shared.endModelPreview();
      else shared.handOver(parcels);
      if (biome) shared.showLists();
      perfMeasure('save', releasedAt);
    });
  };

  /** The image of a stamp, or null while a creator's stamp is still being read. */
  const stampImage = (id: string): GreyImage | null =>
    isPresetStamp(id) ? presetStamp(id) : (shared.stampImages.get(id) ?? null);

  /** Press the stamp where the pointer is, at most once a brush width along a drag. */
  const pressStamp = (at: { x: number; z: number }, mask: StrokeMask): Coords[] => {
    if (!shared.field) return [];
    const b = shared.state.brush;
    if (
      shared.lastStamp &&
      Math.hypot(at.x - shared.lastStamp.x, at.z - shared.lastStamp.z) < b.radius * 2
    )
      return [];
    shared.lastStamp = { x: at.x, z: at.z };
    const image = stampImage(b.stamp);
    if (!image) {
      shared.setState({ hint: 'That stamp’s image could not be read.' });
      return [];
    }
    const turn = b.stampRotation + (shared.random() - 0.5) * 2 * b.rotationJitter;
    const size = b.radius * (1 + (shared.random() - 0.5) * 2 * b.sizeJitter);
    let mode = b.stampMode;
    if (shared.modifiers.shift && mode === 'raise') mode = 'lower';
    else if (shared.modifiers.shift && mode === 'lower') mode = 'raise';
    return applyStamp(
      shared.field,
      {
        image,
        center: at,
        radius: Math.max(MIN_BRUSH_RADIUS, size),
        rotation: (turn * Math.PI) / 180,
        height: b.stampHeight,
        mode,
        base: stampBase,
      },
      mask.vertex,
    );
  };

  /** Alt+click: take the height under the pointer for Flatten, or its layer for Paint. */
  const pick = (point: { x: number; y: number; z: number }) => {
    if (!shared.field) return;
    if (shared.state.mode === 'paint') {
      shared.setState({
        brush: { ...shared.state.brush, layer: shared.field.paintAt(point.x, point.z) },
      });
    } else if (shared.state.mode === 'sculpt') {
      shared.setState({
        flattenHeight: point.y,
        brush: { ...shared.state.brush, kind: 'flatten' },
      });
    }
  };

  const rampClick = (point: { x: number; y: number; z: number }) => {
    if (!shared.field) return;
    const start = shared.state.rampStart;
    if (!start) {
      shared.setState({ rampStart: point });
      return;
    }
    shared.setState({ rampStart: null });
    const parcels = applyRamp(shared.field, start, point, shared.state.brush.radius * 2);
    shared.touch(parcels);
    if (parcels.length === 0) return;
    if (!shared.modelPreview()) shared.drawPreview(parcels);
    void shared.enqueue(async () => {
      await shared.commit(await shared.saveParcels(parcels));
      if (!shared.modelPreview()) shared.handOver(parcels);
    });
  };

  const addWaterAt = (point: { x: number; z: number }) => {
    if (!shared.field) return;
    const water = shared.waterAt(point);
    const hint = shared.waterBlock(point, water);
    shared.setState({ hint });
    if (hint !== null || !water) return;
    const grid = shared.bakedNow();
    void shared.enqueue(async () => {
      if (!shared.field || shared.root === null) return;
      // Another click or a stroke may have been saved while this one waited its turn.
      const ground = shared.bakedNow();
      const clicked = { x: point.x, z: point.z, level: Math.round(water.level * 100) / 100 };
      const spot = keepWet(ground, clicked, grid, () => water.region);
      const { x, z, level } = spot;
      const at = vertexAt(ground, x, z);
      const dry = at < 0 || ground.heights[at] >= level;
      const late = shared.waterBlock(point, dry ? null : water, spot);
      if (late !== null) {
        shared.setState({ hint: late });
        return;
      }
      const body: WaterBody = {
        id: freshId(
          water.open ? 'sea' : 'pond',
          shared.settings.water.map(w => w.id),
        ),
        x,
        z,
        level,
        style: shared.state.brush.waterStyle,
      };
      forgetMoves(shared.waterMoves, body.id);
      shared.settings = { ...shared.settings, water: [...shared.settings.water, body] };
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(shared.settings),
      };
      const ecs: EcsEdit[] = [];
      await shared.saveWater([body], shared.root, files, ecs);
      await shared.saveAroundWater([body], files, ecs);
      await shared.commit({ files, ecs });
      shared.showLists();
      shared.drawCursor();
    });
  };

  const isRamp = () => shared.state.mode === 'sculpt' && shared.state.brush.kind === 'ramp';

  /** Where a stroke first meets the ground: its axis lock, stamp and Flatten heights start there. */
  const beginStrokeAt = (point: { x: number; y: number; z: number }) => {
    shared.strokeStart = point;
    stampBase = point.y;
    shared.flattenTarget = shared.state.flattenHeight ?? point.y;
  };

  Object.assign(shared, {
    step,
    endStroke,
    pick,
    rampClick,
    addWaterAt,
    isRamp,
    beginStrokeAt,
  } satisfies Partial<Shared>);
}
