import type { Entity } from '@dcl/ecs';
import type { EcsEdit } from '../../types';
import type { Coords, TerrainField } from '../field';
import { parcelKey } from '../field';
import { VISIBLE_LIFT, chunkOrigin } from '../mesh';
import type { EngineBake } from '../engine';
import type { ScatterCopy, WaterBody } from '../codec';
import { encodeScatter, scatterPath } from '../codec';
import type { BakedGrass } from '../grass';
import { GRASS_CARD_PATH, bakeGrass, grassCardBytes } from '../grass';
import {
  WATER_NORMAL_PATH,
  bakeWater,
  coveredWater,
  waterNormalBytes,
  waterProbe,
  wetParcels,
} from '../water';
import type { WaterProbe } from '../water';
import { bakeScatter } from '../scatter';
import { followWater, moveDryPoints } from './water-points';
import type { SpawnPointValue } from '../spawn';
import { liftBuriedSpawnPoints } from '../spawn';
import {
  SETTINGS_PATH,
  encodeParcel,
  encodeSettings,
  isBakedPath,
  parcelOfChunkPath,
  quantizeParcels,
  sourcePath,
} from '../codec';
import {
  GLTF,
  TRANSFORM,
  LOCK,
  SCENE,
  PREVIEW_HANDOVER_MS,
  textOf,
  newRevision,
  looksOnly,
  atOrigin,
  scatterKey,
  chunkValue,
} from './state';
import type { GltfValue } from './state';
import type { Shared, SaveWhat, SaveSnapshot } from './shared';

/** The terrain session's saving: baking chunks, scatter, water and grass into one commit. */
export function installSave(shared: Shared): void {
  const { ctx } = shared;

  /** Add a file to a commit unless the scene already has these exact bytes under that name. */
  const addFile = (files: Record<string, Uint8Array>, path: string, bytes: Uint8Array) => {
    if (shared.knownFiles.has(path)) return;
    files[path] = bytes;
    shared.knownFiles.add(path);
    shared.keptFiles.add(path);
  };

  /** Edits that bake one parcel's scattered copies, a file and an entity per model. */
  const saveScatter = async (
    parcel: Coords,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
    baked0?: TerrainField,
    only?: ReadonlySet<number>,
  ) => {
    if (!shared.field) return;
    const key = parcelKey(parcel);
    const copies: ScatterCopy[] = shared.scatterCopies.get(key) ?? [];
    if (shared.scatterDirty.has(key)) {
      files[scatterPath(parcel)] = encodeScatter(copies);
      shared.scatterDirty.delete(key);
    }
    const origin = chunkOrigin(shared.field, parcel);
    let ground: TerrainField | null = null;
    let water: WaterProbe | null = null;
    for (const [index, model] of shared.settings.scatter.entries()) {
      // A scatter stroke changed only its models' copies: the others' files stay as they are.
      if (only && !only.has(index)) continue;
      const entityKey = scatterKey(parcel, model.id);
      const existing = shared.scatterEntities.get(entityKey);
      let baked = null;
      if (copies.some(c => c.model === index)) {
        try {
          ground ??= baked0 ?? shared.bakedNow();
          water ??= waterProbe(ground, shared.settings.water);
          baked = await bakeScatter(
            ground,
            parcel,
            index,
            model,
            await shared.scatterSource(model),
            copies,
            water,
          );
        } catch {
          continue; // the panel shows the model's problem; its copies stay as they are
        }
      }
      if (!baked) {
        if (existing) {
          ecs.push({ op: 'removeEntity', entity: existing.entity });
          shared.scatterEntities.delete(entityKey);
        }
        continue;
      }
      for (const [path, bytes] of Object.entries(baked.files)) addFile(files, path, bytes);
      if (baked.path === existing?.src) continue;
      addFile(files, baked.path, baked.bytes);
      if (existing) {
        ecs.push({
          op: 'put',
          entity: existing.entity,
          component: GLTF,
          value: looksOnly(baked.path),
        });
        existing.src = baked.path;
      } else {
        const ref = `scatter:${entityKey}`;
        ecs.push({
          op: 'createEntity',
          ref,
          name: `${model.name} ${parcel.x},${parcel.y}`,
          parent,
          components: {
            [TRANSFORM]: atOrigin(origin.x, 0, origin.z),
            [GLTF]: looksOnly(baked.path),
            [LOCK]: { value: true },
          },
        });
        // The entity id is known once the commit lands; the next load reads it.
        shared.scatterEntities.set(entityKey, { entity: -1 as Entity, src: baked.path });
      }
    }
  };

  /** Edits that bake water bodies again over the ground as it is now. */
  const saveWater = async (
    bodies: WaterBody[],
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
    baked?: TerrainField,
  ) => {
    if (!shared.field) return;
    const ground = baked ?? shared.bakedNow();
    const { water } = shared.settings;
    const covered = coveredWater(ground, water);
    // A change to one body may cover others, or uncover some that were not drawn.
    const others = water.filter(
      ({ id }) =>
        !bodies.some(body => body.id === id) && covered.has(id) === shared.waterEntities.has(id),
    );
    await putWater(
      [...bodies, ...others].map(body => ({
        body,
        baked: covered.has(body.id) ? null : bakeWater(ground, body),
      })),
      parent,
      files,
      ecs,
    );
  };

  /** Edits that show water bodies as baked (a null bake: the body holds no water now). */
  const putWater = async (
    bodies: EngineBake['water'],
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (bodies.length === 0) return;
    if (!shared.knownFiles.has(WATER_NORMAL_PATH)) {
      addFile(
        files,
        WATER_NORMAL_PATH,
        (await ctx.files.read(WATER_NORMAL_PATH)) ?? (await waterNormalBytes()),
      );
    }
    for (const { body, baked } of bodies) {
      const existing = shared.waterEntities.get(body.id);
      if (!baked) {
        if (existing) {
          ecs.push({ op: 'removeEntity', entity: existing.entity });
          shared.waterEntities.delete(body.id);
        }
        continue;
      }
      shared.waterMaterials.set(baked.path, baked.materials);
      if (baked.path === existing?.src) continue;
      addFile(files, baked.path, baked.bytes);
      const transform = atOrigin(baked.origin.x, baked.origin.y, baked.origin.z);
      if (existing) {
        ecs.push({ op: 'put', entity: existing.entity, component: TRANSFORM, value: transform });
        ecs.push({
          op: 'put',
          entity: existing.entity,
          component: GLTF,
          value: looksOnly(baked.path),
        });
        existing.src = baked.path;
      } else {
        ecs.push({
          op: 'createEntity',
          ref: `water:${body.id}`,
          name: `Water ${body.id}`,
          parent,
          components: {
            [TRANSFORM]: transform,
            [GLTF]: looksOnly(baked.path),
            [LOCK]: { value: true },
          },
        });
        shared.waterEntities.set(body.id, { entity: -1 as Entity, src: baked.path });
      }
    }
  };

  /** Edits that bake one parcel's grass: a file and an entity, or none where nothing grows. */
  const saveGrass = async (
    parcel: Coords,
    baked: TerrainField,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    await putGrass(parcel, bakeGrass(baked, parcel, shared.settings), parent, files, ecs);
  };

  /** Edits that show one parcel's grass as baked (null: nothing grows there). */
  const putGrass = async (
    parcel: Coords,
    grown: BakedGrass | null,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    const key = parcelKey(parcel);
    const existing = shared.grassEntities.get(key);
    shared.grassTriangles.set(key, grown?.triangles ?? 0);
    if (!grown) {
      if (existing) {
        ecs.push({ op: 'removeEntity', entity: existing.entity });
        shared.grassEntities.delete(key);
      }
      return;
    }
    if (!shared.knownFiles.has(GRASS_CARD_PATH)) {
      addFile(
        files,
        GRASS_CARD_PATH,
        (await ctx.files.read(GRASS_CARD_PATH)) ?? (await grassCardBytes()),
      );
    }
    if (grown.path === existing?.src) return;
    addFile(files, grown.path, grown.bytes);
    if (existing) {
      ecs.push({
        op: 'put',
        entity: existing.entity,
        component: GLTF,
        value: looksOnly(grown.path),
      });
      existing.src = grown.path;
    } else {
      const origin = chunkOrigin(shared.field!, parcel);
      ecs.push({
        op: 'createEntity',
        ref: `grass:${key}`,
        name: `Grass ${parcel.x},${parcel.y}`,
        parent,
        components: {
          [TRANSFORM]: atOrigin(origin.x, 0, origin.z),
          [GLTF]: looksOnly(grown.path),
          [LOCK]: { value: true },
        },
      });
      shared.grassEntities.set(key, { entity: -1 as Entity, src: grown.path });
    }
  };

  /**
   * What a save of the given parcels writes, frozen now: their heights rounded as files keep
   * them, a copy of the field, and the engine's bake of it. A save waits its turn in the
   * queue while the creator may already be on the next stroke; it writes this, not that.
   */
  const snapshotSave = (parcels: Coords[], what: SaveWhat = {}): SaveSnapshot => {
    const live = shared.field!;
    const ground = what.ground ?? true;
    const kept = parcels.filter(p => shared.chunks.has(parcelKey(p)));
    if (ground) quantizeParcels(live, kept);
    shared.touch(kept, ground);
    const withWater = what.water ?? ground;
    const waterGround = ground || withWater ? shared.bakedNow().clone() : null;
    if (ground && waterGround) {
      if (shared.settled) moveDryPoints(shared, waterGround, shared.settled, what.waterWas);
      shared.settled = waterGround;
    }
    const scattered =
      (what.scatter ?? true) &&
      kept.some(p => (shared.scatterCopies.get(parcelKey(p))?.length ?? 0) > 0);
    const bake = shared.ask({
      kind: 'bake',
      parcels: kept,
      ground,
      grass: true,
      water: withWater ? followWater(shared) : [],
    });
    bake.catch(() => {}); // awaited by the save, which reports it
    return {
      field: live.clone(),
      baked: scattered ? (waterGround ?? shared.bakedNow().clone()) : null,
      waterGround,
      groundChanges: shared.groundChanges,
      bake,
      edits: new Set(shared.waitingEdits),
      held: shared.heldEdit,
      moves: { of: shared.waterMoves, copy: new Map(shared.waterMoves) },
    };
  };

  /**
   * Files and edits that save the given parcels' current heights and paint, the copies
   * scattered on them, their grass, and the water (which may now hold more or less).
   * `ground: false` keeps the ground models; `source` still saves the parcels' files.
   */
  const saveParcels = async (parcels: Coords[], what: SaveWhat = {}, snapshot?: SaveSnapshot) => {
    const files: Record<string, Uint8Array> = shared.takePendingTextures();
    const ecs: EcsEdit[] = [];
    if (!shared.field || shared.root === null) return { files, ecs };
    const ground = what.ground ?? true;
    const snap = snapshot ?? snapshotSave(parcels, what);
    if (snap.moves.of !== shared.waterMoves) {
      // A failed save read the scene again meanwhile: this ground still needs its moves.
      for (const [from, to] of snap.moves.copy) {
        if (!shared.waterMoves.has(from)) shared.waterMoves.set(from, to);
      }
    }
    followWater(shared);
    const baked = await snap.bake;
    const chunkOf = new Map(baked.ground.map(c => [parcelKey(c.parcel), c]));
    const grassOf = new Map(baked.grass.map(g => [parcelKey(g.parcel), g.baked]));
    const saveSource = (parcel: Coords) => {
      const bytes = encodeParcel(snap.field, parcel);
      files[sourcePath(parcel)] = bytes;
      shared.noteGroundFile(bytes, snap, parcel);
    };
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const chunk = shared.chunks.get(key);
      if (!chunk) continue;
      if (!ground && what.source) saveSource(parcel);
      const made = chunkOf.get(key);
      if (ground && made) {
        saveSource(parcel);
        files[made.path] = made.bytes;
        shared.keptFiles.add(made.path);
        shared.knownFiles.add(made.path);
        shared.chunkTriangles.set(key, made.triangles);
        if (made.path !== chunk.src) {
          ecs.push({
            op: 'put',
            entity: chunk.entity,
            component: GLTF,
            value: chunkValue(made.path),
          });
          // Recorded before the commit lands, so the change it causes isn't taken for an outside edit.
          chunk.src = made.path;
          if (shared.modelPreview()) shared.watchSavedModels([key]);
        }
      }
      if (what.scatter ?? true) {
        const only = what.scatterModels ? (what.scatterModels.get(key) ?? new Set()) : undefined;
        await saveScatter(parcel, shared.root, files, ecs, snap.baked ?? undefined, only);
      }
      await putGrass(parcel, grassOf.get(key) ?? null, shared.root, files, ecs);
    }
    const { water } = shared.settings;
    const same = JSON.stringify(baked.water.map(({ body }) => body)) === JSON.stringify(water);
    if (baked.water.length === 0 || same) await putWater(baked.water, shared.root, files, ecs);
    else {
      // The water changed while this save waited: the bake would bring back what it was. It goes
      // on this save's ground, not a later stroke's, unless the ground was raised with it since.
      const raised = snap.groundChanges !== shared.groundChanges;
      const on = raised ? undefined : (snap.waterGround ?? undefined);
      await saveWater(water, shared.root, files, ecs, on);
    }
    shared.countUseSoon();
    shared.setState({ triangles: shared.totalTriangles() });
    return { files, ecs };
  };

  /**
   * Rebake the scatter and grass of the parcels the given bodies fill (as they were and as
   * they are), so copies and grass that avoid water follow a body as it comes, rises or goes.
   */
  const saveAroundWater = async (
    bodies: WaterBody[],
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (!shared.field || shared.root === null) return;
    const ground = shared.bakedNow();
    const parcels = new Map<string, Coords>();
    for (const parcel of wetParcels(ground, bodies)) parcels.set(parcelKey(parcel), parcel);
    for (const parcel of parcels.values()) {
      if (!shared.chunks.has(parcelKey(parcel))) continue;
      await saveScatter(parcel, shared.root, files, ecs, ground);
      await saveGrass(parcel, ground, shared.root, files, ecs);
    }
    if (parcels.size > 0) shared.countUseSoon();
  };

  /**
   * Take each parcel's live preview away once the viewport shows its saved model, and show
   * the chunk again: before that, it would show the model from before the stroke. A viewport
   * that cannot tell when a model is shown gets its usual swap time.
   */
  const handOver = (parcels: Coords[]) => {
    const swapMs = ctx.surface?.modelSwapMs ?? PREVIEW_HANDOVER_MS;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const previous = shared.handovers.get(key);
      if (previous) previous.cancelled = true;
      const handover = { cancelled: false };
      shared.handovers.set(key, handover);
      const chunk = shared.chunks.get(key);
      const shown =
        chunk && ctx.surface?.whenModelShown
          ? ctx.surface.whenModelShown(chunk.entity, chunk.src)
          : Promise.resolve('unsupported' as const);
      void shown
        .catch(() => 'unsupported' as const)
        .then(result =>
          result === 'unsupported'
            ? new Promise<void>(resolve => setTimeout(resolve, swapMs))
            : undefined,
        )
        .then(() => {
          if (handover.cancelled || shared.disposed) return;
          shared.handovers.delete(key);
          if (shared.strokeDirty.has(key)) return; // a new stroke is drawing it again
          shared.removePreview(key);
          const entity = shared.chunks.get(key)?.entity;
          if (entity !== undefined) ctx.surface?.setEntitiesHidden([entity], false);
          shared.previewed.delete(key);
        });
    }
  };

  /** A put that lifts the spawn points this edit's ground buries, if any. */
  const spawnLift = async (files: Record<string, Uint8Array> | undefined): Promise<EcsEdit[]> => {
    if (!shared.field || !Object.keys(files ?? {}).some(path => parcelOfChunkPath(path) !== null)) {
      return [];
    }
    const [scene] = await ctx.scene.query<{ spawnPoints?: SpawnPointValue[] }>(SCENE);
    if (!scene?.value.spawnPoints?.length) return [];
    // The engine samples the ground: first learn where, then lift with its answers.
    const where = new Map<string, { x: number; z: number }>();
    liftBuriedSpawnPoints(scene.value.spawnPoints, (x, z) => {
      where.set(`${x},${z}`, { x, z });
      return 0;
    });
    const points = [...where.values()];
    const heights = await shared.ask({ kind: 'sample', points });
    const ground = new Map(points.map((p, i) => [`${p.x},${p.z}`, heights[i]]));
    const lifted = liftBuriedSpawnPoints(scene.value.spawnPoints, (x, z) => {
      const h = ground.get(`${x},${z}`);
      return h === null || h === undefined ? null : h + VISIBLE_LIFT;
    });
    if (!lifted) return [];
    return [
      {
        op: 'put',
        entity: scene.entity,
        component: SCENE,
        value: { ...scene.value, spawnPoints: lifted },
      },
    ];
  };

  /** The baked files that entities show now and none will once the edits are applied. */
  const replacedFiles = async (ecs: EcsEdit[]): Promise<string[]> => {
    if (ecs.length === 0) return [];
    const shown = new Map<Entity, string>();
    for (const { entity, value } of await ctx.scene.query<GltfValue>(GLTF)) {
      shown.set(entity, value.src);
    }
    const before = new Set([...shown.values()].filter(isBakedPath));

    const gone = new Set<Entity>();
    const created: unknown[] = [];
    for (const edit of ecs) {
      if (edit.op === 'removeEntity') gone.add(edit.entity);
      else if (edit.op === 'createEntity') created.push(edit.components?.[GLTF]);
      else if (edit.component === GLTF) {
        if (typeof edit.entity === 'number') {
          shown.set(edit.entity, (edit.value as GltfValue).src);
        } else created.push(edit.value);
      }
    }
    if (gone.size > 0) {
      // An entity goes with everything under it.
      const children = new Map<Entity, Entity[]>();
      for (const { entity, value } of await ctx.scene.query<{ parent?: Entity }>(TRANSFORM)) {
        if (value.parent === undefined) continue;
        const siblings = children.get(value.parent);
        if (siblings) siblings.push(entity);
        else children.set(value.parent, [entity]);
      }
      // A set also visits what is added to it on the way.
      for (const entity of gone) {
        shown.delete(entity);
        for (const child of children.get(entity) ?? []) gone.add(child);
      }
    }
    const after = new Set(shown.values());
    for (const value of created) if (value) after.add((value as GltfValue).src);
    return [...before].filter(path => !after.has(path));
  };

  /** Commit, then learn the ids of entities the commit created. */
  const commit = async (edits: { files?: Record<string, Uint8Array>; ecs?: EcsEdit[] }) => {
    // The session doesn't know what the scene holds: saves still queued would write over it.
    if (shared.loadFailed) {
      throw new Error(shared.state.error ?? 'The terrain could not be read. Try again.');
    }
    // Every edit rewrites terrain.json with a new revision, so its undo shows in that file
    // even when it changed no model (a layer setting, a locked area).
    followWater(shared);
    const written = encodeSettings(shared.settings, newRevision());
    shared.settingsText = textOf(written);
    const lift = await spawnLift(edits.files);
    const remove = (await replacedFiles(edits.ecs ?? [])).filter(path => !edits.files?.[path]);
    try {
      const { removed } = await ctx.commit({
        ...edits,
        ...(lift.length > 0 ? { ecs: [...(edits.ecs ?? []), ...lift] } : {}),
        files: { ...edits.files, [SETTINGS_PATH]: written },
        remove,
      });
      shared.forgetFiles(removed);
    } catch (e) {
      // What the session took as saved (chunk files, models) may not be: read the scene
      // again, so the next edit writes everything it needs instead of skipping it.
      await shared.noteLanded(edits.files ?? {});
      await shared.loadOrFail();
      throw e;
    }
    shared.noteWritten(Object.values(edits.files ?? {}));
    if (edits.ecs?.some(e => e.op === 'createEntity')) {
      const baked = await shared.readBaked();
      for (const [key, found] of baked.ground) {
        const chunk = shared.chunks.get(key);
        if (chunk) chunk.entity = found.entity;
      }
      shared.scatterEntities = baked.scatter;
      shared.waterEntities = baked.water;
      shared.rippleEntities = await shared.readRipples();
      shared.grassEntities = baked.grass;
    }
  };

  Object.assign(shared, {
    saveScatter,
    saveWater,
    snapshotSave,
    saveParcels,
    saveAroundWater,
    handOver,
    commit,
  } satisfies Partial<Shared>);
}
