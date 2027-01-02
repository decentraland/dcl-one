import type { Entity } from '@dcl/ecs';
import type { ToolTransform } from '../../../renderer/types';
import type { EcsEdit } from '../../types';
import type { Coords } from '../field';
import { t } from '../../../i18n';
import { parcelKey } from '../field';
import { perfMeasure, perfNow } from '../perf';
import type { ScatterModel } from '../codec';
import type { StrokeMask } from '../masks';
import { fitsWater } from '../water';
import type { ScatterPick, ScatterSource } from '../scatter';
import {
  copyReach,
  dropOutside,
  placeScatter,
  placementInScene,
  readScatterSource,
  fitsInScene,
  scatterDab,
  scatterTarget,
} from '../scatter';
import {
  PREVIEW_HANDOVER_MS,
  SCATTER_FILL_SECONDS,
  NEW_SCATTER_MODEL,
  freshId,
  scatterKey,
} from './state';
import type { Shared } from './shared';

/** The terrain session's scattered models: placing, drawing live and reading their sources. */
export function installScatter(shared: Shared): void {
  const { ctx } = shared;

  /** Scatter models read once per session, by scene path. */
  const scatterSources = new Map<string, Promise<ScatterSource>>();

  /** Each read source's sideways reach, so a dab keeps copies off the scene edge. */
  const scatterReach = new Map<string, Pick<ScatterSource, 'reach' | 'extent'>>();

  /** Show a pair's baked model again and take its live copies away. */
  const dropLiveScatter = (key: string) => {
    const live = shared.liveScatter.get(key);
    if (!live) return;
    if (live.handover) live.handover.cancelled = true;
    shared.liveScatter.delete(key);
    ctx.surface?.setInstances?.(live.id, null);
    if (live.hidden !== null) ctx.surface?.setEntitiesHidden([live.hidden], false);
  };

  /**
   * Draw the given pairs' copies live, as their bake would place them, and hide their baked
   * models: a dab shows its copies the next frame, and an erased copy goes at once.
   */
  const showLiveScatter = (pairs: Iterable<{ parcel: Coords; index: number }>) => {
    const surface = ctx.surface;
    if (!shared.field || !surface?.setInstances) return;
    const started = perfNow();
    const ground = shared.bakedNow();
    const water = shared.strokeWater();
    for (const { parcel, index } of pairs) {
      const model = shared.settings.scatter[index];
      if (!model) continue;
      const key = scatterKey(parcel, model.id);
      const instances = new Map<number, ToolTransform>();
      const copies = shared.scatterCopies.get(parcelKey(parcel)) ?? [];
      for (const placed of placeScatter(ground, parcel, index, model, copies, water)) {
        instances.set(shared.copyKey(placed.copy), placementInScene(ground, parcel, placed));
      }
      let live = shared.liveScatter.get(key);
      if (!live) {
        live = { id: `scatter:${parcelKey(parcel)}:${model.id}`, hidden: null, handover: null };
        shared.liveScatter.set(key, live);
      }
      // A pair's entity is known once the commit that made it lands, maybe mid-handover.
      const baked = shared.scatterEntities.get(key);
      if (live.hidden === null && baked && baked.entity !== (-1 as Entity)) {
        live.hidden = baked.entity;
        surface.setEntitiesHidden([baked.entity], true);
      }
      if (live.handover) {
        live.handover.cancelled = true;
        live.handover = null;
      }
      surface.setInstances(live.id, { src: model.src, instances });
    }
    perfMeasure('scatter-live', started);
  };

  /** Keep the brush's models loaded in the viewport, so a first dab draws at once. */
  const warmScatterModels = (indices: number[]) => {
    const surface = ctx.surface;
    if (!surface?.setInstances) return;
    for (const index of indices) {
      const model = shared.settings.scatter[index];
      if (!model || shared.warmModels.get(model.id) === model.src) continue;
      shared.warmModels.set(model.id, model.src);
      surface.setInstances(`scatter-warm:${model.id}`, { src: model.src, instances: new Map() });
    }
  };

  /**
   * Start loading the brush's models as soon as they are in it (added, ticked, or there when
   * the tool opens): their source for the brush, and the model in the viewport, which keeps
   * copies sent while it loads and draws them once it has. Models gone from the list let go.
   */
  const warmBrush = () => {
    const kept = new Set(shared.settings.scatter.map(m => m.id));
    for (const id of [...shared.warmModels.keys()]) {
      if (kept.has(id)) continue;
      shared.warmModels.delete(id);
      ctx.surface?.setInstances?.(`scatter-warm:${id}`, null);
    }
    if (shared.root === null) return;
    const indices = brushModels();
    for (const index of indices) void scatterSource(shared.settings.scatter[index]);
    warmScatterModels(indices);
  };

  /**
   * Take the saved pairs' live copies away once the viewport shows their new baked model, and
   * show that model again: before then it would show the copies from before the stroke.
   */
  const handOverScatter = (keys: Iterable<string>) => {
    const swapMs = ctx.surface?.modelSwapMs ?? PREVIEW_HANDOVER_MS;
    for (const key of keys) {
      const live = shared.liveScatter.get(key);
      if (!live) continue;
      if (live.handover) live.handover.cancelled = true;
      const handover = { cancelled: false };
      live.handover = handover;
      const baked = shared.scatterEntities.get(key);
      const known = baked && baked.entity !== (-1 as Entity);
      const shown: Promise<'shown' | 'failed' | 'unsupported'> = !known
        ? Promise.resolve('shown') // every copy went: nothing to wait for
        : ctx.surface?.whenModelShown
          ? ctx.surface.whenModelShown(baked.entity, baked.src)
          : Promise.resolve('unsupported');
      void shown
        .catch(() => 'unsupported' as const)
        .then(result =>
          result === 'unsupported'
            ? new Promise<void>(resolve => setTimeout(resolve, swapMs))
            : undefined,
        )
        .then(() => {
          if (handover.cancelled || shared.disposed) return;
          if (known && baked.entity !== live.hidden) {
            ctx.surface?.setEntitiesHidden([baked.entity], false);
          }
          dropLiveScatter(key);
        });
    }
  };

  /** A model's reach at scale 1 as its source was last read; 0 until then. */
  const reachOfModel = (model: ScatterModel) => {
    const source = scatterReach.get(model.src);
    return source ? copyReach(model, source) : 0;
  };

  /** Copies placed before new ones kept inside the scene are checked once per session. */
  let scatterTidied = false;

  /**
   * Remove scattered copies that reach past the scene's parcels (placed before the scatter
   * brush kept them inside), so the bake stays within the scene. One undo step, saying so.
   */
  const tidyScatter = async () => {
    if (scatterTidied || !shared.field || shared.scatterCopies.size === 0) return;
    scatterTidied = true;
    const models = shared.settings.scatter;
    const reaches = await Promise.all(
      models.map(model =>
        scatterSource(model).then(
          source => copyReach(model, source),
          () => undefined,
        ),
      ),
    );
    const reachOf = (model: number) => reaches[model];
    // Only a scene with such copies queues a save: a check on a copy of the map changes nothing.
    if (
      !shared.field ||
      dropOutside(shared.field, new Map(shared.scatterCopies), reachOf).dropped === 0
    )
      return;
    await shared.enqueue(async () => {
      if (!shared.field || shared.root === null || shared.settings.scatter !== models) return;
      const { parcels, dropped } = dropOutside(shared.field, shared.scatterCopies, reachOf);
      if (dropped === 0) return;
      const files: Record<string, Uint8Array> = {};
      const ecs: EcsEdit[] = [];
      for (const parcel of parcels) {
        shared.scatterDirty.set(parcelKey(parcel), parcel);
        await shared.saveScatter(parcel, shared.root, files, ecs);
      }
      await shared.commit({ files, ecs });
      shared.setState({
        hint: t(
          'Removed {count, plural, one {# scattered copy} other {# scattered copies}} that reached outside the scene.',
          { count: dropped },
        ),
      });
      shared.showLists();
    });
  };

  /** A scatter model's source, read once per session; a failure is shown on the model. */
  const scatterSource = (model: ScatterModel) => {
    let source = scatterSources.get(model.src);
    if (!source) {
      source = readScatterSource(model.src, path => ctx.files.read(path));
      scatterSources.set(model.src, source);
      source.then(
        read => {
          shared.scatterProblems.delete(model.src);
          scatterReach.set(model.src, read);
        },
        e => shared.scatterProblems.set(model.src, e instanceof Error ? e.message : String(e)),
      );
    }
    return source;
  };

  /** Scatter the models' copies under the brush for `dt` seconds; the parcels it changed. */
  const placeCopies = (
    at: { x: number; z: number },
    dt: number,
    models: { index: number; model: ScatterModel }[],
    mask: StrokeMask,
  ): Coords[] => {
    if (!shared.field) return [];
    const { radius, strength } = shared.state.brush;
    const wet = shared.strokeWater();
    const mix: ScatterPick[] = models.map(({ index, model }) => ({
      index,
      model,
      reach: reachOfModel(model),
    }));
    // A held brush fills its circle over SCATTER_FILL_SECONDS rather than in one frame.
    const target = Math.max(1, scatterTarget(radius, strength, mix));
    shared.scatterCarry = Math.min(
      target,
      shared.scatterCarry + (target / SCATTER_FILL_SECONDS) * dt,
    );
    const dab = scatterDab(
      shared.field,
      shared.scatterCopies,
      at,
      radius,
      strength,
      mix,
      shared.random,
      (x, z, index) =>
        mask.point(x, z) &&
        fitsWater(wet, shared.settings.scatter[index]?.water ?? 'anywhere', x, z),
      Math.floor(shared.scatterCarry),
      index => {
        const model = shared.settings.scatter[index];
        return model ? reachOfModel(model) : 0;
      },
    );
    shared.scatterCarry -= dab.placed ?? 0;
    if (!dab.placed) {
      const wide = mix.find(
        p => !fitsInScene(shared.field!, at.x, at.z, p.reach * p.model.scaleMin),
      );
      if (wide)
        shared.strokeTooWide = { name: wide.model.name, reach: wide.reach * wide.model.scaleMin };
    }
    return dab;
  };

  /** Note copies of these models changed on these parcels, for the live view and the save. */
  const noteScatter = (changed: Coords[], indices: number[]) => {
    for (const parcel of changed) {
      shared.scatterDirty.set(parcelKey(parcel), parcel);
      for (const index of indices) {
        const pair = { parcel, index };
        shared.strokeScatter.set(`${parcelKey(parcel)}|${index}`, pair);
        shared.frameScatter.set(`${parcelKey(parcel)}|${index}`, pair);
      }
    }
  };

  /** The models the scatter brush places or erases. */
  const brushModels = () => {
    const mix = shared.state.brush.mix.filter(i => shared.settings.scatter[i]);
    if (mix.length > 0) return mix;
    return shared.settings.scatter[shared.state.brush.model] ? [shared.state.brush.model] : [];
  };

  /** A scatter model read from its file, with the settings a new one starts with. */
  const newScatterModel = async (
    src: string,
    name: string,
    others: ScatterModel[] = shared.settings.scatter,
  ): Promise<ScatterModel> => {
    scatterSources.delete(src);
    const read = await scatterSource({ src } as ScatterModel);
    return {
      ...NEW_SCATTER_MODEL,
      id: freshId(
        name,
        others.map(m => m.id),
      ),
      name,
      src,
      triangles: read.triangles,
    };
  };

  Object.assign(shared, {
    dropLiveScatter,
    showLiveScatter,
    warmScatterModels,
    warmBrush,
    handOverScatter,
    tidyScatter,
    scatterSource,
    placeCopies,
    noteScatter,
    brushModels,
    newScatterModel,
  } satisfies Partial<Shared>);
}
