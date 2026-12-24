import type { Entity } from '@dcl/ecs';

import type { LocalDataLayer } from '../../data-layer/host';
import { createLocalDataLayer } from '../../data-layer/host';
import {
  createTempEngineContext,
  generateMinimalComposite,
} from '../../data-layer/client/feeded-local-fs';
import { createEngineContext } from '../../data-layer/host/utils/engine';
import { createFileSystemInterface } from '../../logic/file-system-interface';
import { createInMemoryStorage } from '../../logic/storage/in-memory';
import { notifyHistoryApplied } from '../../tools/history';
import { connectCrdtToEngine } from '../connect-stream';
import type { SdkContextValue } from '../context';
import { createEnumEntityId } from '../enum-entity';
import { createInspectorEngine } from '../inspector-engine';
import { createOperations } from '../operations';
import { isSceneEntity, isStaged } from '../stage';
import { ROOT } from '../tree';
import type { DocumentEvent, Motion, Move } from './documents';
import { createDocuments } from './documents';
import { getTransforms } from './links';
import { getNames } from './parts';
import { createBlueprintSession } from './session';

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

async function openEditor(storage = createStorage(), motion?: Motion) {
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
  const session = createBlueprintSession(scene, dataLayer);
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
    onEvent: event => events.push(event),
  });
  const find = (name: string, own = engine) =>
    [...own.getEntitiesWith(getNames(own))].find(([, { value }]) => value === name)?.[0];
  return {
    storage,
    dataLayer,
    engine,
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
  const [id] = session.getState().blueprints.keys();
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

async function moveWheel(editor: Editor, y: number) {
  const { sdk, top } = editor.documents.getActive()!;
  const wheel = wheelOf(sdk.engine, top);
  getTransforms(sdk.engine).getMutable(wheel).position.y = y;
  await sdk.operations.dispatch();
  await settle(250);
}

describe('the open blueprints', () => {
  it('should draw the blueprint, and leave the scene as it is', async () => {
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
    expect(editor.events).toEqual([
      { kind: 'saved', name: 'Gate', updated: [first, second], kept: [] },
    ]);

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
    notifyHistoryApplied();
    await settle(250);
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, top)).position.y).toBe(0);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(false);
    expect(editor.session.getState().blueprints.size).toBe(1);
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
    const path = `.editor/blueprints/${id}.json`;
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
    await editor.storage.writeFile(`.editor/blueprints/${id}.json`, Buffer.from('{"base'));
    await editor.documents.restore();
    expect(editor.events).toEqual([{ kind: 'unreadable', name: 'Gate' }]);
    expect(editor.documents.getState().tabs).toMatchObject([{ isDirty: false }]);
  });

  it('should show the changed copies once the creator is back at them, and keep a picture', async () => {
    const present = vi.fn(async (_move: Move, swap: () => Promise<void>) => swap());
    const takePicture = vi.fn(async () => new Uint8Array([1, 2, 3]));
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
    const editor = await openEditor(createStorage(), { present, takePicture, forget: () => {} });
    const { id, first, second } = await addGates(editor);
    await editor.documents.open(id, first);
    expect(present.mock.lastCall![0]).toMatchObject({ from: null, to: id, way: 'in', changed: [] });
    await moveWheel(editor, 3);
    await editor.documents.save(id);
    expect(editor.documents.getState().pictures.get(id)).toBe('blob:1');
    expect(await editor.storage.readFile(`.editor/blueprints/${id}.jpg`)).toHaveLength(3);
    await editor.documents.close(id);
    expect(present.mock.lastCall![0]).toMatchObject({
      from: id,
      to: null,
      way: 'out',
      changed: [first, second],
    });
    vi.unstubAllGlobals();
  });

  it('should take an edit from outside, but never over its own', async () => {
    const editor = await openEditor();
    const { id, first } = await addGates(editor);
    await editor.documents.open(id);
    const { path } = editor.session.getState().blueprints.get(id)!;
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

  it('should update a blueprint inside another, and go back to where it was opened', async () => {
    const editor = await openEditor();
    const { id: gate, first } = await addGates(editor);
    const tower = editor.operations.addChild(ROOT, 'Tower');
    editor.operations.setParent(first, tower);
    await editor.operations.dispatch();
    await editor.session.create([tower], 'Tower');
    const towerId = [...editor.session.getState().blueprints.keys()].find(id => id !== gate)!;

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
