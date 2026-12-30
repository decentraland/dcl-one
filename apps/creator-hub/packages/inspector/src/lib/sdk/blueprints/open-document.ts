import type { Entity, IEngine } from '@dcl/ecs';

import type { LocalDataLayer } from '../../data-layer/host';
import type { DataLayerRpcClient } from '../../data-layer/types';
import { connectCrdtToEngine } from '../connect-stream';
import type { SdkContextValue } from '../context';
import { createEnumEntityId } from '../enum-entity';
import { createInspectorEngine } from '../inspector-engine';
import { isRoot } from '../nodes';
import { createOperations } from '../operations';
import { onBeforeDispatch } from '../operations/before-dispatch';
import setParent from '../operations/set-parent';
import { createStageContainer, releaseStaged, setTop } from '../stage';
import { ROOT } from '../tree';
import type { Blueprint } from './blueprint';
import type { Contents, Place } from './document';
import { buildContents, mergeContents, openContents, writeContents } from './document';
import type { BlueprintSession } from './session';
import { createBlueprintSession } from './session';
import { deleteEntity } from './write-copies';
import { getTransforms } from './links';
import { getNames } from './parts';

/** How long after an edit the document is compared with what was saved. */
const COMPARE_DELAY_MS = 200;

/** A blueprint that is open to be edited, next to the scene and drawn by the same renderer. */
export type OpenDocument = {
  id: string;
  path: string;
  sdk: SdkContextValue;
  dataLayer: DataLayerRpcClient;
  /** For the copies of other blueprints in it. */
  session: BlueprintSession;
  /** The entity that holds all the others. */
  top: Entity;
  /** The one that holds the top where it stands, or the top. */
  stageRoot: Entity;
  /** The version on disk, as its entities would write it. */
  getSaved: () => string;
  isDirty: () => boolean;
  /** Resolves once every edit so far is in it, and `isDirty` counts them. */
  flush: () => Promise<void>;
  /** The blueprint with every edit so far. */
  build: () => Promise<Blueprint>;
  /** Tells it that this is what is on disk now. */
  setSaved: (blueprint: Blueprint | null) => void;
  /** Takes over what is on disk, in place of what it has. That can't be undone. */
  reload: (blueprint: Blueprint) => Promise<void>;
  /**
   * Takes over what an edit made elsewhere in the editor changed in its file, as one undo step. Its
   * own edits stay, but `isForced` ones win over an edit of the same property.
   */
  merge: (from: Blueprint, to: Blueprint, options: { isForced: boolean }) => Promise<void>;
  /** Goes back to what is on disk, as one undo step. */
  discard: (blueprint: Blueprint) => Promise<void>;
  /** Its file has another name now, which it takes over unless it was given one of its own. */
  followName: (name: string) => Promise<void>;
  /** Takes its entities away from the renderer. */
  close: () => Promise<void>;
};

type Options = {
  scene: SdkContextValue;
  rendererEngine: IEngine;
  dataLayer: LocalDataLayer;
  blueprint: Blueprint;
  /** Edits of it that were not saved when the editor closed, to go on with. */
  draft?: Blueprint;
  place: Place;
  /** Called after each edit, and when it starts or stops being different from what is saved. */
  onChange: () => void;
};

export async function openDocument(options: Options): Promise<OpenDocument> {
  const { scene, rendererEngine, dataLayer, blueprint, draft, place, onChange } = options;
  const { id, path } = blueprint;
  const used = new Set<Entity>();
  const createContainer = () => createStageContainer(entity => used.add(entity));
  let contents!: Contents;
  let saved = blueprint.revision;
  let savedName = blueprint.name;
  let isDirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const setDirty = (next: boolean) => {
    isDirty = next;
    onChange();
  };
  const buildNow = () => buildContents(host.engine, contents, { id, path }).blueprint;
  const isSaved = () => {
    const { revision, name } = buildNow();
    return revision === saved && name === savedName;
  };
  const compare = () => {
    clearTimeout(timer);
    setDirty(!isSaved());
  };

  const host = await dataLayer.openDocument({
    entityContainer: createContainer(),
    fill: engine => (contents = openContents(engine, draft ?? blueprint, place)),
    onChange: () => {
      // Building it takes a while with many parts, so an edit counts as one until that is done.
      setDirty(true);
      clearTimeout(timer);
      timer = setTimeout(compare, COMPARE_DELAY_MS);
    },
  });
  if (draft) isDirty = !isSaved();
  // Opening can write a part another way than its file has it, which is no edit.
  else saved = buildNow().revision;

  const { engine, components, events, dispose } = createInspectorEngine(createContainer());
  const operations = createOperations(engine, { isDocument: true });
  const { top } = contents;
  setTop(engine, top);
  const disconnects = [
    connectCrdtToEngine(engine, host.dataLayer.crdtStream, 'Document'),
    connectCrdtToEngine(rendererEngine, host.stageStream, 'DocumentRenderer', entity =>
      used.has(entity),
    ),
  ];
  await waitFor(engine, top);

  const stopGathering = onBeforeDispatch(engine, () => gather(engine, top));
  const sdk: SdkContextValue = {
    engine,
    components,
    events,
    dispose,
    operations,
    enumEntity: createEnumEntityId(engine),
    renderer: scene.renderer,
    currentRendererId: scene.currentRendererId,
  };
  const session = createBlueprintSession(sdk, host.dataLayer, { within: id });
  await session.load();

  /** Waits until the host has every edit. */
  const flush = async () => {
    await session.settle();
    await operations.dispatch();
    await nextTask();
    await host.settle();
  };

  const replace = async (blueprint: Blueprint) => {
    await flush();
    writeContents(engine, contents, blueprint);
    await flush();
    // Its entities can write a part another way than its file has it, which is no edit.
    saved = buildNow().revision;
    savedName = blueprint.name;
    compare();
  };

  const setSaved = (blueprint: Blueprint | null) => {
    saved = blueprint?.revision ?? '';
    savedName = blueprint?.name ?? '';
    compare();
  };

  return {
    id,
    path,
    sdk,
    dataLayer: host.dataLayer,
    session,
    top,
    stageRoot: getStageRoot(engine, top),
    getSaved: () => saved,
    isDirty: () => isDirty,
    flush,
    async build() {
      await flush();
      return buildNow();
    },
    setSaved,
    async merge(from, to, options) {
      await flush();
      mergeContents(engine, contents, from, to, options);
      await flush();
      setSaved(to);
    },
    async reload(blueprint) {
      await replace(blueprint);
      host.clearHistory();
    },
    discard: replace,
    async followName(name) {
      const names = getNames(engine);
      const isOwn = names.getOrNull(top)?.value !== savedName;
      savedName = name;
      if (!isOwn) {
        names.createOrReplace(top, { value: name });
        await flush();
      }
      compare();
    },
    async close() {
      clearTimeout(timer);
      session.dispose();
      stopGathering();
      for (const disconnect of disconnects) disconnect();
      dispose();
      for (const entity of used) deleteEntity(rendererEngine, entity);
      await rendererEngine.update(1);
      // Only now its renderer can forget the numbers too: until here an undo could need them.
      for (const entity of used) rendererEngine.removeEntity(entity);
      await rendererEngine.update(1);
      releaseStaged(used);
    },
  };
}

function getStageRoot(engine: IEngine, top: Entity): Entity {
  const parent = getTransforms(engine).get(top).parent;
  return parent ? getStageRoot(engine, parent) : top;
}

/** Resolves once the engine got the entity over its connection. */
async function waitFor(engine: IEngine, entity: Entity): Promise<void> {
  const Transform = getTransforms(engine);
  while (!Transform.has(entity)) await nextTask();
}

/** By then what one engine sent has reached the others. */
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

/** Moves what was added next to the top into it, where it is: a blueprint has one top. */
function gather(engine: IEngine, top: Entity): void {
  const Transform = getTransforms(engine);
  const path = new Set([ROOT, top]);
  for (let at = top; at !== ROOT; path.add(at)) at = (Transform.get(at).parent ?? ROOT) as Entity;
  // Beside the top, or beside one of the entities that hold it where it stands.
  const loose = [...engine.getEntitiesWith(Transform)].filter(
    ([entity, { parent }]) =>
      parent !== top &&
      path.has((parent ?? ROOT) as Entity) &&
      !path.has(entity) &&
      !isRoot(entity),
  );
  for (const [entity] of loose) setParent(engine)(entity, top);
}
