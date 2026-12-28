import type { ToolKeyEvent, ToolPointerEvent } from '../../../renderer/types';
import { raycastTerrain } from '../ray';
import { NO_MASK, strokeMask } from '../masks';
import { BIOMES } from '../biomes';
import { PARCEL_SIZE, parcelKey } from '../field';
import type { MaskTab } from './state';
import {
  SCULPT_KINDS,
  AUTO_LAYER,
  MIN_BRUSH_RADIUS,
  MAX_BRUSH_RADIUS,
  MIN_BRUSH_STRENGTH,
  RADIUS_STEP,
  STRENGTH_STEP,
} from './state';
import type { Shared } from './shared';

/** The terrain session's pointer and keyboard input. */
export function installInput(shared: Shared): void {
  const { ctx } = shared;
  const NO_TERRAIN_HINT =
    'This parcel has no terrain yet. Fit to the parcels to spread the terrain over it.';

  /** Whether `point` is over a parcel the scene gained since the terrain was made. */
  const bareParcelAt = (point: { x: number; z: number }) => {
    if (!shared.field || !shared.state.layoutChanged) return false;
    const parcel = {
      x: Math.floor(point.x / PARCEL_SIZE) + shared.field.layout.base.x,
      y: Math.floor(point.z / PARCEL_SIZE) + shared.field.layout.base.y,
    };
    return !shared.chunks.has(parcelKey(parcel));
  };

  /** Masks follow the ground as the stroke found it, so a stroke can't fight itself. */
  const readStrokeMasks = () => {
    if (!shared.field) return;
    const tab = shared.strokeMode as MaskTab;
    const mask = shared.strokeLocks ? NO_MASK : (shared.state.masks[tab] ?? NO_MASK);
    shared.strokeMasks = strokeMask(
      shared.field,
      mask,
      mask.layers ? shared.bakedNow().paint : shared.field.paint,
    );
  };

  const onPointer = (event: ToolPointerEvent) => {
    if (!shared.field || shared.state.status !== 'ready') {
      // A button let go while the ground can't be read must not leave the brush drawing after.
      if (event.phase === 'up' || event.phase === 'leave') shared.endStroke();
      return;
    }
    shared.modifiers = event.modifiers;
    const point = raycastTerrain(shared.field, event.ray);
    if (shared.adjust) {
      if (point && event.phase === 'move') adjustTo(point);
      return;
    }
    if (event.phase === 'leave') {
      shared.hit = null;
      shared.endStroke();
      shared.drawCursor();
      return;
    }
    // A stroke pressed off the ground starts where the pointer first reaches it.
    if (point && shared.stroking && !shared.strokeStart) shared.beginStrokeAt(point);
    shared.hit = point && shared.stroking ? shared.onAxis(point) : point;
    if (shared.state.showReadout) {
      const readout = shared.hit ? shared.readoutAt(shared.hit) : null;
      const same =
        readout && shared.state.readout
          ? readout.height === shared.state.readout.height &&
            readout.slope === shared.state.readout.slope &&
            readout.layer === shared.state.readout.layer
          : readout === shared.state.readout;
      if (!same) shared.setState({ readout });
    }
    shared.drawCursor();
    if (event.phase === 'move') shared.warmWater();
    // A stroke dragged onto such a parcel changes nothing there.
    if (
      event.phase === 'move' &&
      shared.stroking &&
      shared.hit &&
      bareParcelAt(shared.hit) &&
      shared.state.hint !== NO_TERRAIN_HINT
    ) {
      shared.setState({ hint: NO_TERRAIN_HINT });
    }
    if (shared.state.mode === 'generate' || shared.state.generating) return;
    if (event.phase === 'down' && event.button === 0) {
      if (shared.state.hint) shared.setState({ hint: null });
      // Picking, water and a ramp's ends need the ground under the press; a stroke doesn't.
      const aimed = event.modifiers.alt || shared.state.mode === 'water' || shared.isRamp();
      if (!point && aimed) return;
      if (point && event.modifiers.alt) {
        shared.pick(point);
        shared.drawCursor();
        return;
      }
      if (point && shared.state.mode === 'water') {
        shared.addWaterAt(point);
        return;
      }
      if (point && shared.isRamp()) {
        shared.rampClick(point);
        shared.drawCursor();
        return;
      }
      // A scene grown since the terrain was made has parcels with no ground to edit yet.
      if (point && bareParcelAt(point)) {
        shared.setState({ hint: NO_TERRAIN_HINT });
        return;
      }
      const locks = shared.state.brush.lockPaint;
      const grass = shared.state.mode === 'scatter' && shared.state.brush.scatterMode === 'grass';
      if (
        !locks &&
        !grass &&
        shared.state.mode === 'scatter' &&
        shared.brushModels().length === 0
      ) {
        shared.setState({ hint: 'Add a model to scatter first.' });
        return;
      }
      let biome: Shared['strokeBiome'] = null;
      if (!locks && shared.state.mode === 'biome') {
        biome = shared.biomeSetup(shared.state.brush.biome);
        if (!biome) {
          shared.setState({ hint: 'Getting the biome ready…' });
          void shared.session.perform({ type: 'prepareBiome', biome: shared.state.brush.biome });
          return;
        }
      }
      shared.strokeInstanced = false;
      shared.strokeBiome = biome;
      if (biome && biome.picks.length > 0) {
        const indices = biome.picks.map(p => p.index);
        for (const index of indices) void shared.scatterSource(shared.settings.scatter[index]);
        shared.strokeInstanced = !!ctx.surface?.instancing && !!ctx.surface.setInstances;
        if (shared.strokeInstanced) shared.warmScatterModels(indices);
        shared.scatterCarry = 1;
      }
      if (!locks && !grass && shared.state.mode === 'scatter') {
        for (const index of shared.brushModels())
          void shared.scatterSource(shared.settings.scatter[index]);
        shared.strokeInstanced = !!ctx.surface?.instancing && !!ctx.surface.setInstances;
        if (shared.strokeInstanced) shared.warmScatterModels(shared.brushModels());
        // The press itself places a copy at once; holding on fills in.
        shared.scatterCarry = 1;
      }
      shared.stroking = true;
      shared.strokeMode = shared.state.mode;
      shared.strokeLocks = locks;
      shared.strokeStart = null;
      shared.lastStamp = null;
      readStrokeMasks();
      shared.heldEdit = shared.beginEdit();
      shared.strokeWet = null;
      shared.lastApplied = null;
      shared.flattenTarget = undefined;
      if (point) shared.beginStrokeAt(point);
      shared.lastFrame = performance.now();
      shared.frame = requestAnimationFrame(shared.step);
    } else if (event.phase === 'up' && event.button === 0) {
      shared.endStroke();
    }
  };

  const clampRadius = (r: number) =>
    Math.round(Math.min(MAX_BRUSH_RADIUS, Math.max(MIN_BRUSH_RADIUS, r)) * 10) / 10;

  const clampStrength = (v: number) =>
    Math.round(Math.min(1, Math.max(MIN_BRUSH_STRENGTH, v)) * 100) / 100;

  const adjustTo = (point: { x: number; z: number }) => {
    if (!shared.adjust) return;
    const distance = Math.hypot(point.x - shared.adjust.center.x, point.z - shared.adjust.center.z);
    const next =
      shared.adjust.kind === 'size'
        ? { radius: clampRadius(distance) }
        : {
            strength: clampStrength(
              distance / Math.max(shared.state.brush.radius, MIN_BRUSH_RADIUS),
            ),
          };
    shared.setState({ brush: { ...shared.state.brush, ...next } });
    shared.drawCursor();
  };

  const endAdjust = () => {
    if (!shared.adjust) return false;
    shared.adjust = null;
    shared.setState({ adjusting: null });
    shared.drawCursor();
    return true;
  };

  /**
   * Keys over the viewport: `[` `]` size, Shift+`[` `]` strength, B held size and Shift+B
   * held strength, 1–9 pick, Esc cancels.
   */
  const onKey = (event: ToolKeyEvent) => {
    if (shared.state.status !== 'ready') return false;
    const brushKey = event.key === 'b' || event.key === 'B';
    if (event.phase === 'up') return brushKey ? endAdjust() : false;
    if (brushKey && !event.modifiers.ctrl && !event.modifiers.alt) {
      const brushes =
        shared.state.mode === 'sculpt' ||
        shared.state.mode === 'paint' ||
        shared.state.mode === 'scatter' ||
        shared.state.mode === 'biome';
      if (!brushes || shared.stroking || !shared.hit || shared.adjust) return false;
      const kind = event.modifiers.shift ? 'strength' : 'size';
      shared.adjust = { kind, center: shared.hit };
      shared.setState({ adjusting: kind });
      shared.drawCursor();
      return true;
    }
    const { brush } = shared.state;
    const strengthKey = event.key === '{' || event.key === '}' || event.modifiers.shift;
    switch (event.key) {
      case '[':
      case ']':
      case '{':
      case '}': {
        const up = event.key === ']' || event.key === '}';
        const next = strengthKey
          ? { strength: clampStrength(brush.strength + (up ? STRENGTH_STEP : -STRENGTH_STEP)) }
          : { radius: clampRadius(up ? brush.radius * RADIUS_STEP : brush.radius / RADIUS_STEP) };
        shared.setState({ brush: { ...brush, ...next } });
        shared.drawCursor();
        return true;
      }
      case 'Escape':
        if (shared.state.rampStart) {
          shared.setState({ rampStart: null });
          shared.drawCursor();
          return true;
        }
        if (shared.state.generating) {
          void shared.session.perform({ type: 'cancelGenerate' });
          return true;
        }
        return false;
    }
    const plain = !event.modifiers.ctrl && !event.modifiers.alt;
    const key = event.key.toLowerCase();
    if (
      plain &&
      (key === 'x' || key === 'z') &&
      shared.state.mode !== 'water' &&
      shared.state.mode !== 'generate'
    ) {
      shared.setState({ brush: { ...brush, axis: brush.axis === key ? 'free' : key } });
      shared.drawCursor();
      return true;
    }
    if (plain && key === 'l' && shared.state.mode !== 'water' && shared.state.mode !== 'generate') {
      shared.setState({ brush: { ...brush, lockPaint: !brush.lockPaint } });
      shared.drawCursor();
      return true;
    }
    if (plain && event.key === '0' && shared.state.mode === 'paint') {
      shared.setState({ brush: { ...brush, paintMode: 'texture', layer: AUTO_LAYER } });
      shared.drawCursor();
      return true;
    }
    const digit = Number(event.key);
    if (!Number.isInteger(digit) || digit < 1 || !plain) {
      return false;
    }
    if (shared.state.mode === 'sculpt' && digit <= SCULPT_KINDS.length) {
      shared.setState({ brush: { ...brush, kind: SCULPT_KINDS[digit - 1] }, rampStart: null });
    } else if (shared.state.mode === 'paint' && digit <= shared.settings.layers.length) {
      shared.setState({ brush: { ...brush, layer: digit - 1 } });
    } else if (shared.state.mode === 'scatter' && digit <= shared.settings.scatter.length) {
      shared.setState({ brush: { ...brush, model: digit - 1 } });
    } else if (shared.state.mode === 'biome' && digit <= BIOMES.length) {
      void shared.session.perform({ type: 'prepareBiome', biome: BIOMES[digit - 1].id });
    } else {
      return false;
    }
    shared.drawCursor();
    return true;
  };

  Object.assign(shared, { onPointer, onKey, readStrokeMasks } satisfies Partial<Shared>);
}
