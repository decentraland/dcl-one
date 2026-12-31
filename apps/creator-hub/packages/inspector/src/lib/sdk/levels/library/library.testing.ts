import type { Entity } from '@dcl/ecs';
import type { AssetComposite } from '@dcl/asset-packs';

import { createLocalDataLayer } from '../../../data-layer/host';
import { createEngineContext } from '../../../data-layer/host/utils/engine';
import { createFileSystemInterface } from '../../../logic/file-system-interface';
import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import { normalizePath } from '../../../utils/path-utils';
import type { EditorComponents, SdkComponents } from '../../components';
import { EditorComponentNames } from '../../components';
import { createOperations } from '../../operations';
import { ROOT } from '../../tree';
import { hash } from '../format';
import { createLevelSession } from '../session';
import { createMyLevels } from './my-levels';
import { hasLibrary, LIBRARY_DIR } from './store';

const encode = (text: string) => Buffer.from(new TextEncoder().encode(text));

/** A folder of the user next to the one of the scene, as the Creator Hub serves them. */
function withShared(own: Storage, shared: Storage): Storage {
  const of = (path: string) => (/^(~my-levels|custom)(\/|$)/.test(path) ? shared : own);
  return {
    // The host finds what a path with `..` in it stands for.
    readFile: path => of(path).readFile(normalizePath(path)),
    writeFile: (path, content) => of(path).writeFile(path, content),
    exists: path => of(path).exists(normalizePath(path)),
    delete: path => of(path).delete(path),
    rmdir: path => of(path).rmdir(path),
    list: path => of(path).list(path),
    stat: path => of(path).stat(path),
    move: (from, to) => of(from).move(from, to),
    trash: path => of(path).trash(path),
  };
}

/** A scene with these files, next to the folders that all scenes of `shared` have. */
export async function openScene(files: Record<string, string>, shared: Storage) {
  const own = createInMemoryStorage(
    Object.fromEntries(Object.entries(files).map(([path, text]) => [path, encode(text)])),
  );
  const fs = createFileSystemInterface(withShared(own, shared));
  const dataLayer = await createLocalDataLayer(fs);
  const { engine } = createEngineContext();
  const operations = createOperations(engine);
  const get = <T>(name: string) => engine.getComponent(name) as T;
  const components = {
    Transform: get<SdkComponents['Transform']>('core::Transform'),
    Name: get<SdkComponents['Name']>('core-schema::Name'),
    GltfContainer: get<SdkComponents['GltfContainer']>('core::GltfContainer'),
    AudioSource: get<SdkComponents['AudioSource']>('core::AudioSource'),
    Script: get<EditorComponents['Script']>(EditorComponentNames.Script),
    Actions: get<EditorComponents['Actions']>(EditorComponentNames.Actions),
    Nodes: get<EditorComponents['Nodes']>(EditorComponentNames.Nodes),
    Link: get<EditorComponents['LevelInstance']>(EditorComponentNames.LevelInstance),
  };
  components.Nodes.createOrReplace(ROOT, { value: [{ entity: ROOT, children: [] }] });
  const session = createLevelSession({ engine, operations }, dataLayer);
  await session.load();
  return {
    ...components,
    engine,
    operations,
    session,
    fs,
    storage: own,
    dataLayer,
    read: async (path: string) => new TextDecoder().decode(await fs.readFile(path)),
    write: (path: string, text: string) => fs.writeFile(path, encode(text)),
  };
}

export type TestScene = Awaited<ReturnType<typeof openScene>>;

/** The files of a storage, without the ones of the levels that are only there for a moment. */
export async function listFiles(storage: Pick<Storage, 'list'>, path = LIBRARY_DIR) {
  const files: string[] = [];
  for (const { name, isDirectory } of await storage.list(path)) {
    if (isDirectory) files.push(...(await listFiles(storage, `${path}/${name}`)));
    else files.push(`${path}/${name}`);
  }
  return files.sort();
}

const gltf = JSON.stringify({
  asset: { version: '2.0' },
  images: [{ uri: '../textures/red%20wood.png' }, { uri: 'data:image/png;base64,AA==' }],
  buffers: [{ uri: 'door.bin' }],
});

export const DOOR_FILES = {
  'assets/models/door.gltf': gltf,
  'assets/models/door.bin': 'geometry',
  'assets/textures/red wood.png': 'wood',
  'assets/sounds/creak.mp3': 'creak',
  'assets/scripts/Door.ts': `import { engine } from '@dcl/sdk/ecs'
import { turn } from '../lib/turn'
export class Door { constructor(public src: string, public speed: number = 1) {} start() { turn(engine) } }`,
  'assets/lib/turn.ts': 'export const turn = (_: unknown) => {}',
};

const LAYOUT = JSON.stringify({
  params: { src: { type: 'string', value: '' }, speed: { type: 'number', value: 1 } },
  actions: [],
});

/** A door with a model, a sound and a script, which all bring more files along. */
export function addDoor({ operations, GltfContainer, AudioSource, Script }: TestScene): Entity {
  const door = operations.addChild(ROOT, 'Door');
  const handle = operations.addChild(door, 'Handle');
  GltfContainer.create(door, { src: 'assets/models/door.gltf' } as never);
  AudioSource.create(handle, { audioClipUrl: 'assets/sounds/creak.mp3', playing: false });
  Script.create(door, { value: [{ path: 'assets/scripts/Door.ts', priority: 0, layout: LAYOUT }] });
  return door;
}

/** The folder of My levels that a level gets. */
export const nameFolder = (slug: string, id: string) => `${slug}-${hash(id)}`;

export const AT = { x: 1, y: 0, z: 1 };
export const PICTURE = new Uint8Array([1, 2]);

/** What the levels that are open in tabs give: none of them is, unless a test says so. */
export function createTabs(scene: TestScene) {
  const pictures = new Map<string, Uint8Array>();
  const dirty = new Map<string, string>();
  return {
    pictures,
    dirty,
    getState: () => ({
      tabs: [...dirty].map(([id, name]) => ({ id, name, isDirty: true, from: null })),
      active: null,
      pictures: new Map(),
    }),
    /** What an open level has copies of, saved or not. */
    uses: new Map<string, string[]>(),
    findUses(id: string) {
      return new Set(this.uses.get(id));
    },
    isDirty: async (id: string) => dirty.has(id),
    replace: scene.session.replace,
    setPicture: async (id: string, picture: Uint8Array) => void pictures.set(id, picture),
  };
}

export async function openMyLevels(scene: TestScene) {
  if (!hasLibrary(scene.fs)) throw new Error('No library');
  const tabs = createTabs(scene);
  const mine = createMyLevels({
    fs: scene.fs,
    session: scene.session,
    documents: tabs,
    drawThumbnail: async () => PICTURE,
  });
  await mine.load();
  return { mine, tabs };
}

type ItemOptions = { id?: string; name?: string; files?: Record<string, string> };

export const writeShared = (shared: Storage, path: string, content: unknown) =>
  shared.writeFile(
    path,
    Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)),
  );

export async function addItem(
  shared: Storage,
  folder: string,
  composite: unknown,
  { id = folder, name = folder, files = {} }: ItemOptions = {},
) {
  for (const [path, content] of Object.entries(files)) {
    await writeShared(shared, `custom/${folder}/${path}`, content);
  }
  await writeShared(shared, `custom/${folder}/composite.json`, composite);
  await writeShared(shared, `custom/${folder}/thumbnail.png`, 'png');
  await writeShared(shared, `custom/${folder}/data.json`, {
    id,
    name,
    category: 'custom',
    tags: [],
  });
}

export const compositeOf = (
  components: Record<string, Record<string, unknown>>,
): AssetComposite => ({
  version: 1,
  components: Object.entries(components).map(([name, data]) => ({
    name,
    data: Object.fromEntries(Object.entries(data).map(([entity, json]) => [entity, { json }])),
  })),
});

/** Something else has the file open, as it happens on Windows. Returns what lets go of it. */
export function lock(
  fs: TestScene['fs'],
  method: 'readFile' | 'move',
  isLocked: (path: string) => boolean,
) {
  const own = fs[method] as (...paths: string[]) => Promise<unknown>;
  Object.assign(fs, {
    [method]: async (...paths: string[]) => {
      if (isLocked(paths.at(-1)!)) throw new Error('EBUSY');
      return own(...paths);
    },
  });
  return () => void Object.assign(fs, { [method]: own });
}

export const LAMP = compositeOf({ 'core::GltfContainer': { 0: { src: '{assetPath}/lamp.glb' } } });
export const LAMP_FILES = { 'lamp.glb': 'lamp' };
