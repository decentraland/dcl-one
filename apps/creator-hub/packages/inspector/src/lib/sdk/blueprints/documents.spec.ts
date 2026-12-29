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
import { findCopy } from './copies';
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
  const canShowStage = vi.fn(async () => true);
  const scene = {
    ...inspector,
    operations,
    enumEntity: createEnumEntityId(engine),
    renderer: { showStage, canShowStage },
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
    canShowStage,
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

  it('should take a missing picture the first time a blueprint opens, before it is shown', async () => {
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

  it('should not give a value to a blueprint whose tab would take it away again', async () => {
    const editor = await openEditor();
    const { engine, operations, documents, events } = editor;
    const { id, first, second } = await addGates(editor);
    await documents.open(id);
    await moveWheel(editor, 3);
    await documents.activate(null);
    const heightOf = (top: Entity) => getTransforms(engine).get(wheelOf(engine, top)).position.y;
    getTransforms(engine).getMutable(wheelOf(engine, first)).position.y = 7;
    await operations.dispatch();

    await expect(documents.applyToBlueprint(first)).rejects.toThrow(
      'Gate is open with changes that are not saved. Save or discard them first',
    );
    expect([first, second].map(heightOf)).toEqual([7, 0]);

    await documents.activate(id);
    await documents.discard(id);
    await settle(250);
    await documents.activate(null);
    await documents.applyToBlueprint(first);
    await settle(250);
    expect([first, second].map(heightOf)).toEqual([7, 7]);
    const { sdk, top } = documents.getAll()[0];
    expect(getTransforms(sdk.engine).get(wheelOf(sdk.engine, top)).position.y).toBe(7);
    expect(documents.getState().tabs[0].isDirty).toBe(false);
    expect(events).toEqual([]);
  });

  it('should not blame another program for what an edit here changes in an unsaved tab', async () => {
    const editor = await openEditor();
    const { engine, operations, documents, events, session } = editor;
    const { id: gate, first, second } = await addGates(editor);
    const tower = operations.addChild(ROOT, 'Tower');
    operations.setParent(first, tower);
    await operations.dispatch();
    await session.create([tower], 'Tower');
    const towerId = [...session.getState().blueprints.keys()].find(id => id !== gate)!;
    await documents.open(towerId);
    const { sdk, top } = documents.getActive()!;
    const bell = sdk.operations.addChild(top, 'Bell');
    await sdk.operations.dispatch();
    await settle(250);
    await documents.activate(null);
    getTransforms(engine).getMutable(wheelOf(engine, second)).position.y = 7;
    await operations.dispatch();
    await documents.applyToBlueprint(second);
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

  it('should not wait for ever for an engine that doesn’t answer', async () => {
    const editor = await openEditor();
    const { id } = await addGates(editor);
    let answer!: (can: boolean) => void;
    editor.canShowStage.mockReturnValue(new Promise(resolve => (answer = resolve)));
    vi.useFakeTimers();
    try {
      const opened = editor.documents.open(id);
      const refused = expect(opened).rejects.toThrow(
        'The scene is still loading. Try again once it is on screen',
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await refused;
    } finally {
      vi.useRealTimers();
    }
    // It isn't an engine that can't.
    answer(true);
    await editor.documents.open(id);
    expect(editor.documents.getState().active).toBe(id);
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

describe('what is done with a blueprint', () => {
  const nameOf = ({ sdk, top }: { sdk: SdkContextValue; top: Entity }) =>
    getNames(sdk.engine).get(top).value;
  const undo = async (dataLayer: Pick<LocalDataLayer, 'undo'>) => {
    await dataLayer.undo({});
    notifyHistoryApplied();
    await settle(50);
  };
  const namesOf = ({ session }: Editor) =>
    [...session.getState().blueprints.values()].map(({ name }) => name).sort();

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

    await undo(document.dataLayer);
    await settle(250);
    expect(getHeight()).toBe(4);
    expect(editor.documents.getState().tabs[0].isDirty).toBe(true);
  });

  it('should rename it in its file and its tab, and leave the copies as they are', async () => {
    const editor = await openEditor();
    const { id, first, second } = await addGates(editor);
    const before = editor.session.getState().blueprints.get(id)!;
    await editor.documents.open(id);
    await editor.documents.activate(null);
    await editor.documents.rename(id, 'Portal');
    const after = editor.session.getState().blueprints.get(id)!;
    expect(after).toMatchObject({ name: 'Portal', path: before.path, revision: before.revision });
    expect(editor.documents.getState().tabs).toMatchObject([{ name: 'Portal', isDirty: false }]);
    expect(getNames(editor.engine).get(first).value).toBe('Gate');
    for (const top of [first, second]) {
      expect(editor.session.getStatus(findCopy(editor.engine, top)!)).toBe('ok');
    }

    await settle(150);
    await undo(editor.dataLayer);
    await editor.session.loadAfterHistory();
    await editor.documents.settle();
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

    await undo(document.dataLayer);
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
    const { blueprints } = editor.session.getState();
    expect(namesOf(editor)).toEqual(['Gate', 'Gate copy', 'Gate copy 2']);
    expect(new Set([...blueprints.values()].map(({ path }) => path)).size).toBe(3);
    await editor.documents.open(copy);
    await moveWheel(editor, 3);
    await editor.documents.save(copy);
    expect(editor.events).toMatchObject([{ kind: 'saved', updated: 0 }]);
  });

  it('should delete it, keep its copies as ordinary entities, and undo both at once', async () => {
    const editor = await openEditor();
    const { id, first, second } = await addGates(editor);
    const { path } = editor.session.getState().blueprints.get(id)!;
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
    await undo(editor.dataLayer);
    await editor.session.loadAfterHistory();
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
    expect(await editor.storage.exists(`.editor/blueprints/${id}.json`)).toBe(false);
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

  it('should take a picture of what is not a blueprint yet, and leave nothing behind', async () => {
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
});
