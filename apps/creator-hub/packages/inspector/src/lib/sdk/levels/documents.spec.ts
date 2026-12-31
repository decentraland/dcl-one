import type { Entity } from '@dcl/ecs';
import { EntityState } from '@dcl/ecs';
import { Matrix } from '@dcl/ecs-math/dist/Matrix';

import type { LocalDataLayer } from '../../data-layer/host';
import { createLocalDataLayer } from '../../data-layer/host';
import {
  createTempEngineContext,
  generateMinimalComposite,
} from '../../data-layer/client/feeded-local-fs';
import { createEngineContext } from '../../data-layer/host/utils/engine';
import { createFileSystemInterface } from '../../logic/file-system-interface';
import { getWorldMatrix } from '../../logic/math';
import { createInMemoryStorage } from '../../logic/storage/in-memory';
import { connectCrdtToEngine } from '../connect-stream';
import type { SdkContextValue } from '../context';
import { createEnumEntityId } from '../enum-entity';
import { createInspectorEngine } from '../inspector-engine';
import { createOperations } from '../operations';
import { isSceneEntity, isStaged } from '../stage';
import { ROOT } from '../tree';
import { blocksTool } from '../../tools/blocks';
import { createToolContext } from '../../tools/context';
import type { Clip } from './clipboard';
import { copyEntities } from './clipboard';
import { findCopy } from './copies';
import type { DocumentEvent, Motion, Move } from './documents';
import { createDocuments } from './documents';
import { getChildren, getTransforms } from './links';
import { getNames } from './parts';
import { createLevelSession } from './session';

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

function createStorage() {
  const storage = createInMemoryStorage({
    'assets/scene/main.composite': Buffer.from(
      JSON.stringify(generateMinimalComposite(createTempEngineContext())),
    ),
    'scene.json': Buffer.from(
      JSON.stringify({ main: 'bin/index.js', scene: { base: '0,0', parcels: ['0,0'] } }),
    ),
  });
  // A folder is there on a disk once something is in it.
  const { exists } = storage;
  storage.exists = async path => (await exists(path)) || (await storage.list(path)).length > 0;
  return storage;
}

async function openEditor(
  storage = createStorage(),
  motion?: Motion,
  settleEdits?: () => Promise<void>,
) {
  const dataLayer = (await createLocalDataLayer(
    createFileSystemInterface(storage),
  )) as LocalDataLayer;
  const inspector = createInspectorEngine();
  const { engine } = inspector;
  const { engine: rendererEngine } = createEngineContext();
  connectCrdtToEngine(engine, dataLayer.crdtStream, 'Inspector');
  connectCrdtToEngine(rendererEngine, dataLayer.crdtStream, 'Renderer', isSceneEntity);
  await settle();
  const operations = createOperations(engine);
  const showStage = vi.fn();
  const scene = {
    ...inspector,
    operations,
    enumEntity: createEnumEntityId(engine),
    renderer: { showStage },
    currentRendererId: 'babylon',
  } as unknown as SdkContextValue;
  const session = createLevelSession(scene, dataLayer);
  await session.load();
  const events: DocumentEvent[] = [];
  const onActivate = vi.fn();
  const documents = createDocuments({
    scene,
    session,
    dataLayer,
    rendererEngine,
    onActivate,
    motion,
    settleEdits,
    onEvent: event => events.push(event),
  });
  const find = (name: string, own = engine) =>
    [...own.getEntitiesWith(getNames(own))].find(([, { value }]) => value === name)?.[0];
  return {
    storage,
    dataLayer,
    scene,
    engine,
    components: scene.components,
    rendererEngine,
    operations,
    session,
    documents,
    events,
    showStage,
    onActivate,
    find,
  };
}

type Editor = Awaited<ReturnType<typeof openEditor>>;

/** A gate with a wheel, placed twice. */
async function addGates({ operations, engine, session }: Editor) {
  const gate = operations.addChild(ROOT, 'Gate');
  const wheel = operations.addChild(gate, 'Wheel');
  getTransforms(engine).getMutable(gate).position = { x: 4, y: 0, z: 4 };
  getTransforms(engine).getMutable(wheel).position = { x: 1, y: 0, z: 0 };
  await operations.dispatch();
  const first = await session.create([gate], 'Gate');
  const [id] = session.getState().levels.keys();
  const second = session.place(id, { x: 8, y: 0, z: 8 });
  await operations.dispatch();
  await settle();
  return { id, first, second };
}

const wheelOf = (own: Editor['engine'], top: Entity) =>
  [...own.getEntitiesWith(getTransforms(own))].find(([, { parent }]) => parent === top)![0];

const countStaged = (editor: Editor) =>
  [...editor.rendererEngine.getEntitiesWith(getTransforms(editor.rendererEngine))].filter(
    ([entity]) => isStaged(entity),
  ).length;

/** Undoes what is on screen, as the editor does. */
async function undo({ dataLayer, documents }: Editor) {
  await settle(150);
  await (documents.getActive()?.dataLayer ?? dataLayer).undo({});
  await documents.loadAfterHistory();
  await settle(250);
}

async function moveWheel(editor: Editor, y: number) {
  const { sdk, top } = editor.documents.getActive()!;
  const wheel = wheelOf(sdk.engine, top);
  getTransforms(sdk.engine).getMutable(wheel).position.y = y;
  await sdk.operations.dispatch();
  await settle(250);
}

describe('the open levels', () => {
  it('should draw the level, and leave the scene as it is', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    const before = editor.engine.getEntitiesWith(getTransforms(editor.engine));
    const count = [...before].length;
    await editor.documents.open(id, first);
    await settle();

    const { sdk, top, stageRoot } = editor.documents.getActive()!;
    expect(editor.documents.getState()).toMatchObject({
      active: id,
      tabs: [{ id, name: 'Gate', isDirty: false, from: null }],
    });
    expect(editor.showStage).toHaveBeenLastCalledWith({ root: stageRoot, top, sdk });
    expect(getTransforms(sdk.engine).get(top).position).toMatchObject({ x: 4, y: 0, z: 4 });
    expect(countStaged(editor)).toBe(2);
    expect([...editor.engine.getEntitiesWith(getTransforms(editor.engine))]).toHaveLength(count);
  });

  it('should change nothing in the scene until it is saved, and then every copy', async () => {
    const editor = await openEditor();
    const { id, first, second } = await addGates(editor);
    await editor.documents.open(id, first);
    await moveWheel(editor, 3);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
    const heights = () =>
      [first, second].map(
        top => getTransforms(editor.engine).get(wheelOf(editor.engine, top)).position.y,
      );
    expect(heights()).toEqual([0, 0]);

    await editor.documents.save(id);
    expect(heights()).toEqual([3, 3]);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
    expect(editor.events).toEqual([{ kind: 'saved', name: 'Gate', updated: 2, kept: [] }]);

    await editor.documents.close(id);
    await settle();
    expect(editor.documents.getState()).toMatchObject({ active: null, tabs: [] });
    expect(editor.showStage).toHaveBeenLastCalledWith(null);
    expect(countStaged(editor)).toBe(0);
  });

  it('should have an undo history of its own', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    const { sdk, top, dataLayer } = editor.documents.getActive()!;
    expect(await dataLayer.getUndoRedoState({})).toMatchObject({ canUndo: false });
    await moveWheel(editor, 3);
    await dataLayer.undo({});
    await editor.documents.loadAfterHistory();
    await settle(250);
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, top)).position.y).toBe(0);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
    expect(editor.session.getState().levels.size).toBe(1);
  });

  it('should keep what is not saved when another tab is shown', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await editor.documents.activate(null);
    expect(editor.onActivate).toHaveBeenLastCalledWith(null);
    await editor.documents.open(id);
    expect(editor.documents.getState().tabs).toHaveLength(1);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
  });

  it('should come back with its edits after the editor closed on them', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await settle(1200);
    await editor.dataLayer.save({});

    const next = await openEditor(editor.storage);
    await next.documents.open(id);
    const { sdk, top } = next.documents.getActive()!;
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, top)).position.y).toBe(3);
    expect(next.documents.getState().tabs[0].isDirty).toBe(true);
    expect(next.events).toEqual([{ kind: 'restored', name: 'Gate', isOutdated: false }]);

    await next.documents.close(id);
    await next.documents.open(id);
    expect(next.documents.getState().tabs[0].isDirty).toBe(false);
  });

  it('should open what was not saved behind the scene, from a host that gives plain bytes', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await settle(1200);
    await editor.dataLayer.save({});

    const { storage } = editor;
    const { readFile } = storage;
    storage.readFile = async path => new Uint8Array(await readFile(path)) as Buffer;
    const next = await openEditor(storage);
    await next.documents.restore();
    expect(next.documents.getState()).toMatchObject({ active: null, tabs: [{ isDirty: true }] });
    expect(next.events).toEqual([{ kind: 'restored', name: 'Gate', isOutdated: false }]);
  });

  it('should keep what is not saved while the edits go on, and nothing once it is saved', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    const { storage } = editor;
    const path = `.editor/levels/${id}.json`;
    const { writeFile } = storage;
    const written: string[] = [];
    storage.writeFile = async (file, content) => {
      if (file === path) {
        written.push(file);
        await settle(400);
      }
      await writeFile(file, content);
    };
    await editor.documents.open(id);
    // Each edit follows the one before it sooner than a draft is written.
    for (const y of [1, 2, 3, 4]) await moveWheel(editor, y);
    expect(written).not.toEqual([]);

    await moveWheel(editor, 5);
    await vi.waitFor(() => expect(written.length).toBeGreaterThan(1), 2000);
    await editor.documents.save(id);
    await settle(1000);
    expect(await storage.exists(path)).toBe(false);
  });

  it('should tell the creator when what was not saved can’t be read', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await editor.storage.writeFile(`.editor/levels/${id}.json`, Buffer.from('{"base'));
    await editor.documents.restore();
    expect(editor.events).toEqual([{ kind: 'unreadable', name: 'Gate' }]);
    expect(editor.documents.getState().tabs).toMatchObject([{ isDirty: false }]);
  });

  it('should show the changed copies once the creator is back at them, and keep a picture', async () => {
    const present = vi.fn(async (_move: Move, swap: () => Promise<void>) => swap());
    const takePicture = vi.fn(async () => new Uint8Array([1, 2, 3]));
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
    const editor = await openEditor(createStorage(), {
      present,
      takePicture,
      forget: () => {},
      showChanged: () => {},
    });
    const { id, first, second } = await addGates(editor);
    await editor.documents.open(id, first);
    expect(present.mock.lastCall![0]).toMatchObject({ from: null, to: id, way: 'in', changed: [] });
    await moveWheel(editor, 3);
    await editor.documents.save(id);
    expect(editor.documents.getState().pictures.get(id)).toBe('blob:1');
    expect(await editor.storage.readFile(`.editor/levels/${id}.jpg`)).toHaveLength(3);
    await editor.documents.close(id);
    expect(present.mock.lastCall![0]).toMatchObject({
      from: id,
      to: null,
      way: 'out',
      changed: [first, second],
    });
    vi.unstubAllGlobals();
  });

  it('should have selected what was selected before, by the time the scene is shown again', async () => {
    const shown: Entity[][] = [];
    const editor = await openEditor(createStorage(), {
      present: async ({ to }, swap) => {
        await swap();
        if (to === null) shown.push(editor.operations.getSelectedEntities());
      },
      takePicture: async () => null,
      forget: () => {},
      showChanged: () => {},
    });
    const { id, first } = await addGates(editor);
    editor.operations.updateSelectedEntity(first);

    await editor.documents.open(id, first);
    await editor.documents.close(id);

    expect(shown).toEqual([[first]]);
  });

  it('should take a missing picture the first time a level opens, before it is shown', async () => {
    const steps: string[] = [];
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
    const editor = await openEditor(createStorage(), {
      present: async ({ to }, swap) => {
        steps.push(to ? 'in' : 'out');
        await swap();
      },
      takePicture: async () => {
        steps.push('picture');
        return new Uint8Array([1, 2, 3]);
      },
      forget: () => {},
      showChanged: () => {},
    });
    const { id, first } = await addGates(editor);

    await editor.documents.open(id, first);
    await editor.documents.close(id);
    await editor.documents.open(id, first);

    expect(steps).toEqual(['picture', 'in', 'out', 'in']);
    vi.unstubAllGlobals();
  });

  it('should take an edit from outside, but never over its own', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    await editor.documents.open(id);
    const { path } = editor.session.getState().levels.get(id)!;
    const setHeight = async (y: number) => {
      const text = (await editor.storage.readFile(path)).toString();
      const file = JSON.parse(text);
      const { data } = file.composite.components.find(
        ({ name }: { name: string }) => name === 'core::Transform',
      );
      data['513'].json.position.y = y;
      await editor.storage.writeFile(path, Buffer.from(JSON.stringify(file)));
      await editor.session.load();
      await editor.documents.settle();
      await settle(250);
    };
    const { sdk, top } = editor.documents.getActive()!;
    const getHeight = () => getTransforms(sdk.engine).get(wheelOf(sdk.engine, top)).position.y;

    await setHeight(5);
    expect(getHeight()).toBe(5);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
    expect(editor.events).toEqual([]);

    await moveWheel(editor, 7);
    await setHeight(6);
    expect(getHeight()).toBe(7);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
    expect(editor.events).toEqual([{ kind: 'conflict', name: 'Gate', isGone: false }]);
    expect(getTransforms(editor.engine).get(wheelOf(editor.engine, first)).position.y).toBe(6);
  });

  /** A gate that is open with an edit that is not saved, and another value on its first copy. */
  async function editBoth(ownHeight = 0) {
    const editor = await openEditor();
    const { engine, operations, documents } = editor;
    const gates = await addGates(editor);
    const { id, first } = gates;
    await documents.open(id);
    const { sdk, top } = documents.getActive()!;
    const wheel = wheelOf(sdk.engine, top);
    const bell = sdk.operations.addChild(top, 'Bell');
    getTransforms(sdk.engine).getMutable(wheel).scale.x = 3;
    getTransforms(sdk.engine).getMutable(wheel).position.y = ownHeight;
    await sdk.operations.dispatch();
    await documents.activate(null);
    await settle(250);
    getTransforms(engine).getMutable(wheelOf(engine, first)).position = { x: 1, y: 7, z: 0 };
    await operations.dispatch();
    const heightOf = (copy: Entity) => getTransforms(engine).get(wheelOf(engine, copy)).position.y;
    const readTab = () => {
      const { position, scale } = getTransforms(sdk.engine).get(wheel);
      const { isDirty } = documents.getState().tabs[0];
      return {
        height: position.y,
        size: scale.x,
        hasBell: getNames(sdk.engine).has(bell),
        isDirty,
      };
    };
    return { ...editor, ...gates, editor, sdk, heightOf, readTab };
  }

  it('should give an applied value to the open tab too, and keep the edits in it', async () => {
    const { documents, id, first, second, heightOf, readTab, events } = await editBoth();
    await documents.applyToLevel(first);
    await settle(250);
    expect([first, second].map(heightOf)).toEqual([7, 7]);
    expect(readTab()).toEqual({ height: 7, size: 3, hasBell: true, isDirty: true });
    expect(events).toEqual([]);

    await documents.save(id);
    await settle(250);
    expect([first, second].map(heightOf)).toEqual([7, 7]);
    expect(readTab()).toEqual({ height: 7, size: 3, hasBell: true, isDirty: false });
  });

  it('should take an applied value back from the open tab with the undo of it', async () => {
    const { editor, documents, first, second, heightOf, readTab, events } = await editBoth();
    await documents.applyToLevel(first);
    await undo(editor);
    expect([first, second].map(heightOf)).toEqual([7, 0]);
    expect(readTab()).toEqual({ height: 0, size: 3, hasBell: true, isDirty: true });
    expect(events).toEqual([]);
  });

  it('should have the value that was applied last, and give the other back in the tab', async () => {
    const { documents, id, first, sdk, readTab } = await editBoth(5);
    await documents.applyToLevel(first);
    await settle(250);
    expect(readTab()).toMatchObject({ height: 7, size: 3 });

    await documents.open(id);
    await documents.getActive()!.dataLayer.undo({});
    await documents.loadAfterHistory();
    await settle(250);
    expect(readTab()).toEqual({ height: 5, size: 3, hasBell: true, isDirty: true });
    expect(sdk).toBe(documents.getActive()!.sdk);
  });

  it('should apply the values of the copy that was on screen, whatever comes on screen', async () => {
    const editor = await openEditor();
    const { engine, operations, documents } = editor;
    const { id, first, second } = await addGates(editor);
    getTransforms(engine).getMutable(wheelOf(engine, first)).position.y = 7;
    await operations.dispatch();
    const opened = documents.open(id);
    await Promise.all([opened, documents.applyToLevel(first)]);
    await settle(250);
    expect(getTransforms(engine).get(wheelOf(engine, second)).position.y).toBe(7);
  });

  it('should not blame another program for what an edit here changes in an unsaved tab', async () => {
    const editor = await openEditor();
    const { engine, operations, documents, events, session } = editor;
    const { id: gate, first, second } = await addGates(editor);
    const tower = operations.addChild(ROOT, 'Tower');
    operations.setParent(first, tower);
    await operations.dispatch();
    await session.create([tower], 'Tower');
    const towerId = [...session.getState().levels.keys()].find(id => id !== gate)!;
    await documents.open(towerId);
    const { sdk, top } = documents.getActive()!;
    const bell = sdk.operations.addChild(top, 'Bell');
    await sdk.operations.dispatch();
    await settle(250);
    await documents.activate(null);
    getTransforms(engine).getMutable(wheelOf(engine, second)).position.y = 7;
    await operations.dispatch();
    await documents.applyToLevel(second);
    await settle(250);
    expect(events).toEqual([]);
    const inner = [...sdk.engine.getEntitiesWith(getTransforms(sdk.engine))].find(
      ([entity, { parent }]) => parent === top && entity !== bell,
    )![0];
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, inner)).position.y).toBe(7);
    expect(documents.getState().tabs[0].isDirty).toBe(true);

    await documents.save(towerId);
    expect(getTransforms(engine).get(wheelOf(engine, second)).position.y).toBe(7);
  });

  it('should go on with the scene when the viewport can’t show the level', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    editor.operations.updateSelectedEntity(first);
    await editor.operations.dispatch();
    editor.showStage.mockRejectedValueOnce(new Error('The 3D engine did not answer in time'));
    await expect(editor.documents.open(id)).rejects.toThrow('The 3D engine did not answer in time');
    expect(editor.documents.getState().active).toBe(null);
    expect(editor.onActivate).toHaveBeenLastCalledWith(null);
    expect(editor.showStage).toHaveBeenLastCalledWith(null);
    expect(editor.operations.getSelectedEntities()).toEqual([first]);

    await editor.documents.open(id);
    expect(editor.documents.getState().active).toBe(id);
  });

  it('should close every tab with the scene, also when the viewport no longer answers', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    editor.showStage.mockRejectedValueOnce(new Error('The 3D engine did not answer'));
    await editor.documents.dispose();
    expect(logged).toHaveBeenCalledOnce();
    expect(editor.documents.getState()).toMatchObject({ active: null, tabs: [] });
    expect(countStaged(editor)).toBe(0);
    logged.mockRestore();
  });

  it('should stay unsaved, with its edits, when the file can’t be written', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    vi.spyOn(editor.dataLayer, 'importAsset').mockRejectedValueOnce(new Error('disk full'));
    await expect(editor.documents.save(id)).rejects.toThrow(
      'Gate was not saved. Your changes are still here.',
    );
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
    await editor.documents.save(id);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
  });

  it('should update a level inside another, and go back to where it was opened', async () => {
    const editor = await openEditor();
    const { id: gate, first } = await addGates(editor);
    const tower = editor.operations.addChild(ROOT, 'Tower');
    editor.operations.setParent(first, tower);
    await editor.operations.dispatch();
    await editor.session.create([tower], 'Tower');
    const towerId = [...editor.session.getState().levels.keys()].find(id => id !== gate)!;

    await editor.documents.open(towerId);
    const outer = editor.documents.getActive()!;
    const inner = wheelOf(outer.sdk.engine, outer.top);
    await editor.documents.open(gate, inner);
    expect(editor.documents.getState().tabs.map(({ from }) => from)).toEqual([null, towerId]);
    expect(editor.documents.getActive()!.session.canPlace(towerId)).toBe(false);
    await moveWheel(editor, 3);
    await editor.documents.save(gate);
    await editor.documents.close(gate);
    expect(editor.documents.getState().active).toBe(towerId);
    const { engine } = outer.sdk;
    const wheel = wheelOf(engine, wheelOf(engine, outer.top));
    expect(getTransforms(engine).get(wheel).position.y).toBe(3);
    await settle(250);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
    expect(editor.events).toMatchObject([{ kind: 'saved', kept: [] }]);
  });
});

describe('a tool in an open level', () => {
  const GLTF = 'core::GltfContainer';
  const TRANSFORM = 'core::Transform';
  const fileOf = (name: string) => `assets/blocks/${name}.glb`;
  const contextOf = ({ scene, dataLayer, documents }: Editor) => {
    const document = documents.getActive();
    const { engine, operations } = document?.sdk ?? scene;
    return createToolContext({
      manifest: blocksTool.manifest,
      engine,
      operations,
      dataLayer: (document?.dataLayer ?? dataLayer) as never,
      surface: null,
    });
  };
  const draw = (editor: Editor, name: string, parent?: Entity) =>
    contextOf(editor).commit({
      files: { [fileOf(name)]: new Uint8Array([1]) },
      ecs: [
        {
          op: 'createEntity',
          ref: 'block',
          name: 'Block',
          parent,
          components: {
            [TRANSFORM]: { position: { x: 6, y: 0, z: 6 } },
            [GLTF]: { src: fileOf(name) },
          },
        },
      ],
    });
  const reshape = (editor: Editor, entity: Entity, name: string) =>
    contextOf(editor).commit({
      files: { [fileOf(name)]: new Uint8Array([2]) },
      ecs: [{ op: 'put', entity, component: GLTF, value: { src: fileOf(name) } }],
    });
  const modelsOf = (editor: Editor) => {
    const { GltfContainer } = editor.components;
    return [...editor.engine.getEntitiesWith(GltfContainer)].map(([, { src }]) => src).sort();
  };

  it('should add to the level, and to every copy once that is saved', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    await editor.documents.open(id, first);
    await draw(editor, 'one');
    await settle();
    expect(modelsOf(editor)).toEqual([]);
    await editor.documents.save(id);
    expect(modelsOf(editor)).toEqual([fileOf('one'), fileOf('one')]);
  });

  it('should add to the level, not beside it, when it opened inside something else', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    const shelf = editor.operations.addChild(ROOT, 'Shelf');
    editor.operations.setParent(first, shelf);
    await editor.operations.dispatch();
    await editor.documents.open(id, first);
    const document = editor.documents.getActive()!;
    expect(document.stageRoot).not.toBe(document.top);
    await draw(editor, 'one', document.stageRoot);
    await editor.documents.save(id);
    expect(modelsOf(editor)).toEqual([fileOf('one'), fileOf('one')]);
  });

  it('should leave the files of what is saved when the edit is undone', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await draw(editor, 'one');
    await editor.documents.save(id);
    await undo(editor);
    expect(editor.find('Block', editor.documents.getActive()!.sdk.engine)).toBeUndefined();
    await editor.documents.close(id);
    expect(modelsOf(editor)).toEqual([fileOf('one'), fileOf('one')]);
    expect(await editor.storage.exists(fileOf('one'))).toBe(true);
  });

  it('should change the level made from a block, and no other block of the scene', async () => {
    const editor = await openEditor();
    await draw(editor, 'one');
    await draw(editor, 'one');
    await draw(editor, 'other');
    await editor.session.create([editor.find('Block')!], 'Wall');
    const [id] = editor.session.getState().levels.keys();
    await editor.documents.open(id);
    await reshape(editor, editor.documents.getActive()!.top, 'two');
    await editor.documents.save(id);
    expect(modelsOf(editor)).toEqual(['one', 'other', 'two'].map(fileOf));
  });

  it('should not delete the one that holds the rest', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    const { top } = editor.documents.getActive()!;
    const removal = contextOf(editor).commit({ ecs: [{ op: 'removeEntity', entity: top }] });
    await expect(removal).rejects.toThrow('holds the rest of the level');
  });

  it('should have its last edit counted and saved, also while that is being written', async () => {
    let edit: Promise<void> = Promise.resolve();
    const editor = await openEditor(undefined, undefined, () => edit);
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    edit = settle().then(() => draw(editor, 'one'));
    expect(await editor.documents.isDirty(id)).toBe(true);
    edit = settle().then(() => draw(editor, 'two'));
    await editor.documents.save(id);
    expect(modelsOf(editor)).toEqual(['one', 'one', 'two', 'two'].map(fileOf));
    expect(await editor.documents.isDirty(id)).toBe(false);
  });
});

describe('what is copied in one tab and pasted in another', () => {
  const FAR = { x: 40, y: 0, z: 40 };

  const placeOf = ({ engine }: Pick<SdkContextValue, 'engine'>, entity: Entity) => {
    const { x, y, z } = Matrix.getTranslation(getWorldMatrix(entity, getTransforms(engine)));
    return [x, y, z].map(value => Math.round(value * 100) / 100);
  };
  const namesIn = (engine: Editor['engine']) =>
    [...engine.getEntitiesWith(getNames(engine))]
      .map(([, { value }]) => value)
      .filter(name => name !== 'Holder')
      .sort();

  /** The gates, and a tree with a leaf that names both the tree and a gate. */
  async function addTree() {
    const editor = await openEditor();
    const gates = await addGates(editor);
    const { engine, operations, components } = editor;
    const tree = operations.addChild(ROOT, 'Tree');
    const leaf = operations.addChild(tree, 'Leaf');
    getTransforms(engine).getMutable(tree).position = { x: 6, y: 0, z: 4 };
    getTransforms(engine).getMutable(leaf).position = { x: 0, y: 2, z: 0 };
    components.Triggers.create(leaf, {
      value: [
        {
          type: 'on_click',
          actions: [
            { id: 501, name: 'Grow' },
            { id: 900, name: 'Of a gate' },
          ],
        },
      ],
    });
    components.Actions.create(tree, {
      id: 501,
      value: [{ name: 'Grow', type: 'open', jsonPayload: '{}' }],
    });
    await operations.dispatch();
    return { ...editor, ...gates, editor, tree, leaf };
  }

  const paste = async (editor: Editor, clip: Clip) => {
    const document = editor.documents.getActive();
    await (document?.session ?? editor.session).paste(clip);
    await settle(250);
    return (document?.sdk ?? editor.scene).operations.getSelectedEntities();
  };

  it('should go from the scene to a level, where it was in the world', async () => {
    const { editor, documents, engine, id, first, tree, leaf } = await addTree();
    const clip = copyEntities(engine, [tree, leaf])!;
    // It is as it was when it was copied.
    engine.removeEntity(leaf);
    engine.removeEntity(tree);
    await editor.operations.dispatch();
    await documents.open(id, first);
    const { sdk, top } = documents.getActive()!;
    const before = namesIn(sdk.engine);

    const [pasted, ...others] = await paste(editor, clip);
    expect(others).toEqual([]);
    expect(getTransforms(sdk.engine).get(pasted).parent).toBe(top);
    expect(placeOf(sdk, pasted)).toEqual([6, 0, 4]);
    const inner = getChildren(sdk.engine).get(pasted)!;
    expect(inner.map(entity => placeOf(sdk, entity))).toEqual([[6, 2, 4]]);
    expect(documents.getState().tabs[0].isDirty).toBe(true);

    // What it names is what was pasted with it, and nothing else.
    const { id: actions } = sdk.components.Actions.get(pasted);
    const [trigger] = sdk.components.Triggers.get(inner[0]).value;
    expect(trigger.actions).toEqual([{ id: actions, name: 'Grow' }]);

    await undo(editor);
    expect(namesIn(sdk.engine)).toEqual(before);
    expect(documents.getState().tabs[0].isDirty).toBe(false);
  });

  it('should go to the top of a level from far away in the scene', async () => {
    const { editor, documents, engine, id, first, tree, leaf } = await addTree();
    getTransforms(engine).getMutable(tree).position = FAR;
    const bush = editor.operations.addChild(ROOT, 'Bush');
    getTransforms(engine).getMutable(bush).position = { ...FAR, x: 44 };
    await editor.operations.dispatch();
    const clip = copyEntities(engine, [tree, bush])!;
    await documents.open(id, first);
    const { sdk } = documents.getActive()!;
    const pasted = await paste(editor, clip);
    // The gate stands at 4, 0, 4.
    expect(pasted.map(entity => placeOf(sdk, entity)).sort()).toEqual([
      [2, 0, 4],
      [6, 0, 4],
    ]);
    expect(engine.getEntityState(leaf)).toBe(EntityState.UsedEntity);
  });

  it('should go from a level to the scene, after its tab was closed', async () => {
    const { editor, documents, engine, id, first } = await addTree();
    await documents.open(id, first);
    const { sdk, top } = documents.getActive()!;
    const clip = copyEntities(sdk.engine, [wheelOf(sdk.engine, top)])!;
    await documents.close(id);
    const before = namesIn(engine);

    const [pasted] = await paste(editor, clip);
    expect(getTransforms(engine).get(pasted).parent).toBe(ROOT);
    expect(placeOf(editor.scene, pasted)).toEqual([5, 0, 4]);
    expect(isStaged(pasted)).toBe(false);
    expect(namesIn(engine)).toHaveLength(before.length + 1);

    await undo(editor);
    expect(namesIn(engine)).toEqual(before);
  });

  it('should go from one level to another, to the same place in it', async () => {
    const { editor, documents, engine, session, id, first, tree } = await addTree();
    getTransforms(engine).getMutable(tree).position = FAR;
    await editor.operations.dispatch();
    await session.create([tree], 'Tree');
    const treeId = [...session.getState().levels.keys()].find(other => other !== id)!;
    await documents.open(id, first);
    const { sdk: from, top } = documents.getActive()!;
    const clip = copyEntities(from.engine, [wheelOf(from.engine, top)])!;
    await documents.open(treeId);
    const { sdk } = documents.getActive()!;
    const [pasted] = await paste(editor, clip);
    expect(getTransforms(sdk.engine).get(pasted).position).toMatchObject({ x: 1, y: 0, z: 0 });
    // The tree opened in the middle of the scene.
    expect(placeOf(sdk, pasted)).toEqual([9, 0, 8]);
    await undo(editor);
    expect(documents.getState().tabs.map(({ isDirty }) => isDirty)).toEqual([false, false]);
  });

  it('should stay a copy with its own values, of the level as it is by then', async () => {
    const { editor, documents, engine, session, id, first, tree } = await addTree();
    const height = 5;
    getTransforms(engine).getMutable(wheelOf(engine, first)).position.y = height;
    await editor.operations.dispatch();
    await session.create([tree], 'Tree');
    const treeId = [...session.getState().levels.keys()].find(other => other !== id)!;
    const clip = copyEntities(engine, [first])!;

    await documents.open(id);
    const { sdk: gate, top } = documents.getActive()!;
    gate.operations.addChild(top, 'Bell');
    await gate.operations.dispatch();
    await documents.save(id);

    await documents.open(treeId);
    const { sdk, session: own } = documents.getActive()!;
    const [pasted] = await paste(editor, clip);
    const copy = findCopy(sdk.engine, pasted)!;
    expect(copy.top).toBe(pasted);
    expect(own.getStatus(copy)).toBe('ok');
    expect(namesIn(sdk.engine)).toContain('Bell');
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, pasted)).position.y).toBe(height);

    await documents.save(treeId);
    expect(session.getState().levels.get(treeId)!.uses).toEqual(new Set([id]));
  });

  it('should refuse a level inside itself, and leave the selection', async () => {
    const { editor, documents, engine, operations, session, id, first, second } = await addTree();
    const tower = operations.addChild(ROOT, 'Tower');
    operations.setParent(second, tower);
    await operations.dispatch();
    const topOfTower = await session.create([tower], 'Tower');
    await documents.open(id);
    const { sdk, top } = documents.getActive()!;
    const wheel = wheelOf(sdk.engine, top);
    sdk.operations.updateSelectedEntity(wheel);
    await sdk.operations.dispatch();
    const before = namesIn(sdk.engine);
    await expect(paste(editor, copyEntities(engine, [first])!)).rejects.toThrow(
      'This is a copy of Gate, which can’t have itself inside',
    );
    await expect(paste(editor, copyEntities(engine, [topOfTower])!)).rejects.toThrow(
      'Tower has Gate inside, which can’t have itself inside',
    );
    expect(sdk.operations.getSelectedEntities()).toEqual([wheel]);
    expect(namesIn(sdk.engine)).toEqual(before);
    expect(documents.getState().tabs[0].isDirty).toBe(false);
  });

  it('should be ordinary entities once the level was deleted', async () => {
    const { editor, documents, engine, id, first, session, tree } = await addTree();
    const clip = copyEntities(engine, [first])!;
    await session.create([tree], 'Tree');
    const treeId = [...session.getState().levels.keys()].find(other => other !== id)!;
    await documents.remove(id);
    await documents.open(treeId);
    const { sdk } = documents.getActive()!;
    const [pasted] = await paste(editor, clip);
    expect(findCopy(sdk.engine, pasted)).toBe(null);
    expect(namesIn(sdk.engine)).toContain('Wheel');
  });

  it('should have nothing to paste of a part of a copy, or of an open level itself', async () => {
    const { documents, engine, id, first } = await addTree();
    expect(copyEntities(engine, [wheelOf(engine, first)])).toBe(null);
    await documents.open(id);
    const { sdk, top } = documents.getActive()!;
    expect(copyEntities(sdk.engine, [top])).toBe(null);
  });
});

describe('what is done with a level', () => {
  const nameOf = ({ sdk, top }: { sdk: SdkContextValue; top: Entity }) =>
    getNames(sdk.engine).get(top).value;
  const namesOf = ({ session }: Editor) =>
    [...session.getState().levels.values()].map(({ name }) => name).sort();

  it('should go back to what is saved in one step, which can be undone', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await moveWheel(editor, 4);
    await editor.documents.discard(id);
    const document = editor.documents.getActive()!;
    const { engine } = document.sdk;
    const getHeight = () => getTransforms(engine).get(wheelOf(engine, document.top)).position.y;
    expect(getHeight()).toBe(0);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);

    await undo(editor);
    expect(getHeight()).toBe(4);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
  });

  it('should rename it in its file and its tab, and leave the copies as they are', async () => {
    const editor = await openEditor();
    const { id, first, second } = await addGates(editor);
    const before = editor.session.getState().levels.get(id)!;
    await editor.documents.open(id);
    await editor.documents.activate(null);
    await editor.documents.rename(id, 'Portal');
    const after = editor.session.getState().levels.get(id)!;
    expect(after).toMatchObject({ name: 'Portal', path: before.path, revision: before.revision });
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Portal', isDirty: false }]);
    expect(getNames(editor.engine).get(first).value).toBe('Gate');
    for (const top of [first, second]) {
      expect(editor.session.getStatus(findCopy(editor.engine, top)!)).toBe('ok');
    }

    await undo(editor);
    expect(namesOf(editor)).toEqual(['Gate']);
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Gate', isDirty: false }]);
  });

  it('should rename the open one in one step, and keep what is not saved in it', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await editor.documents.rename(id, 'Portal');
    await settle(250);
    const document = editor.documents.getActive()!;
    expect(namesOf(editor)).toEqual(['Portal']);
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Portal', isDirty: true }]);

    await undo(editor);
    await editor.documents.settle();
    await settle(250);
    expect(namesOf(editor)).toEqual(['Gate']);
    expect(nameOf(document)).toBe('Gate');
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Gate', isDirty: true }]);
  });

  it('should save a name that was only changed in the tree', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    await editor.documents.open(id);
    const { sdk, top } = editor.documents.getActive()!;
    getNames(sdk.engine).createOrReplace(top, { value: 'Arch' });
    await sdk.operations.dispatch();
    await settle(250);
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Arch', isDirty: true }]);
    await editor.documents.save(id);
    expect(namesOf(editor)).toEqual(['Arch']);
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Arch', isDirty: false }]);
  });

  it('should make another one that has nothing to do with the first', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    const copy = await editor.documents.duplicate(id);
    await editor.documents.duplicate(copy);
    const { levels } = editor.session.getState();
    expect(namesOf(editor)).toEqual(['Gate', 'Gate copy', 'Gate copy 2']);
    expect(new Set([...levels.values()].map(({ path }) => path)).size).toBe(3);
    await editor.documents.open(copy);
    await moveWheel(editor, 3);
    await editor.documents.save(copy);
    expect(editor.events).toMatchObject([{ kind: 'saved', updated: 0 }]);
  });

  it('should delete it, keep its copies as ordinary entities, and undo both at once', async () => {
    const editor = await openEditor();
    const { id, first, second } = await addGates(editor);
    const { path } = editor.session.getState().levels.get(id)!;
    await editor.documents.open(id);
    // The history takes the value before an edit from the last save of the scene.
    await editor.dataLayer.save({});
    expect(await editor.documents.remove(id)).toEqual([first, second]);
    expect(editor.documents.getState()).toMatchObject({ tabs: [], active: null });
    expect(await editor.storage.exists(path)).toBe(false);
    expect(namesOf(editor)).toEqual([]);
    expect(findCopy(editor.engine, first)).toBeNull();
    expect(editor.find('Wheel')).toBeDefined();

    await settle(150);
    await undo(editor);
    expect(await editor.storage.exists(path)).toBe(true);
    expect(namesOf(editor)).toEqual(['Gate']);
    for (const top of [first, second]) {
      expect(editor.session.getStatus(findCopy(editor.engine, top)!)).toBe('ok');
    }
  });

  it('should change nothing when the file can’t be written or deleted', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    await editor.documents.open(id);
    await moveWheel(editor, 3);
    await settle(250);
    await editor.documents.activate(null);
    vi.spyOn(editor.dataLayer, 'importAsset').mockRejectedValue(new Error('disk full'));
    const removal = vi.spyOn(editor.dataLayer, 'removeAssets');
    removal.mockRejectedValue(new Error('in use'));

    await expect(editor.documents.rename(id, 'Portal')).rejects.toThrow();
    await expect(editor.documents.duplicate(id)).rejects.toThrow();
    await expect(editor.documents.remove(id)).rejects.toThrow('Gate was not deleted');

    expect(namesOf(editor)).toEqual(['Gate']);
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Gate', isDirty: true }]);
    expect(editor.session.getStatus(findCopy(editor.engine, first)!)).toBe('ok');

    removal.mockRestore();
    await editor.documents.remove(id);
    expect(namesOf(editor)).toEqual([]);
    expect(editor.documents.getState().tabs).toEqual([]);
    expect(await editor.storage.exists(`.editor/levels/${id}.json`)).toBe(false);
  });

  it('should not delete one that is inside another', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    const tower = editor.operations.addChild(ROOT, 'Tower');
    editor.operations.setParent(first, tower);
    await editor.operations.dispatch();
    await editor.session.create([tower], 'Tower');
    expect(editor.documents.findUser(id)).toBe('Tower');
    await expect(editor.documents.remove(id)).rejects.toThrow('Gate is used inside Tower');
    expect(namesOf(editor)).toEqual(['Gate', 'Tower']);
  });

  it('should say which levels an open one has copies of, also before it is saved', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    const tower = editor.operations.addChild(ROOT, 'Tower');
    await editor.operations.dispatch();
    const top = await editor.session.create([tower], 'Tower');
    const levels = [...editor.session.getState().levels.values()];
    const level = levels.find(({ name }) => name === 'Tower')!.id;
    expect(editor.documents.findUses(level)).toEqual(new Set());
    await editor.documents.open(level, top);
    await editor.documents.getActive()!.session.place(id, { x: 0, y: 0, z: 0 });
    expect(editor.documents.findUses(level)).toEqual(new Set([id]));
  });

  it('should take a picture of what is not a level yet, and leave nothing behind', async () => {
    const takePicture = vi.fn(
      async (_: unknown, show: () => Promise<void>, restore: () => Promise<void>) => {
        await show();
        await restore();
        return new Uint8Array([1]);
      },
    );
    const present = async (_move: Move, swap: () => Promise<void>) => swap();
    const editor = await openEditor(createStorage(), {
      present,
      takePicture,
      forget: () => {},
      showChanged: () => {},
    });
    const lamp = editor.operations.addChild(ROOT, 'Lamp');
    await editor.operations.dispatch();
    const draft = editor.session.draft([lamp], 'Lamp');
    expect(await editor.documents.takePicture(draft)).toHaveLength(1);
    // In the color of the card, which it is seen on.
    expect(editor.showStage.mock.calls.map(([stage]) => stage?.backdrop ?? null)).toEqual([
      '#35424f',
      null,
    ]);
    expect(countStaged(editor)).toBe(0);
    expect(editor.documents.getState().tabs).toEqual([]);
    expect(namesOf(editor)).toEqual([]);
  });

  describe('while the scene runs', () => {
    const openRunning = async (motion?: Motion) => {
      const editor = await openEditor(createStorage(), motion);
      const gates = await addGates(editor);
      const run = { isRunning: false, isWaiting: false };
      const sceneRun = {
        isRunning: () => run.isRunning,
        setRunning: vi.fn((isRunning: boolean) => {
          if (run.isWaiting) run.isWaiting = isRunning;
          else run.isRunning = isRunning;
        }),
        reset: vi.fn(async () => void (run.isRunning = false)),
      };
      Object.assign(editor.scene.renderer, { sceneRun });
      return { ...editor, ...gates, run, sceneRun };
    };

    it('should stop it before a level is on screen, also one that is open already', async () => {
      const { documents, showStage, id, run } = await openRunning();
      const states: boolean[] = [];
      showStage.mockImplementation(async stage => void (stage && states.push(run.isRunning)));
      run.isRunning = true;
      await documents.open(id);
      await documents.activate(null);
      run.isRunning = true;
      await documents.activate(id);
      expect(states).toEqual([false, false]);
    });

    it('should not run it once it is loaded, when a level was opened meanwhile', async () => {
      const { documents, id, run, sceneRun } = await openRunning();
      run.isWaiting = true;
      await documents.open(id);
      expect(run).toEqual({ isRunning: false, isWaiting: false });
      expect(sceneRun.reset).not.toHaveBeenCalled();
    });

    it('should go on running when only the tab of a level is closed', async () => {
      const { documents, id, run } = await openRunning();
      await documents.open(id);
      await documents.activate(null);
      run.isRunning = true;
      await documents.close(id);
      expect(run.isRunning).toBe(true);
    });

    it('should not show a level in it for a picture', async () => {
      const takePicture = vi.fn(async () => new Uint8Array([1]));
      const { documents, session, id, run } = await openRunning({
        present: async (_move, swap) => swap(),
        takePicture,
        forget: () => {},
        showChanged: () => {},
      });
      run.isRunning = true;
      const picture = await documents.takePicture(session.getState().levels.get(id)!);
      expect(picture).toBeNull();
      expect(takePicture).not.toHaveBeenCalled();
      expect(run.isRunning).toBe(true);
    });
  });
});
