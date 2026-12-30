import type { Entity } from '@dcl/ecs';

import { createLocalDataLayer } from '../../../data-layer/host';
import { createEngineContext } from '../../../data-layer/host/utils/engine';
import { createFileSystemInterface } from '../../../logic/file-system-interface';
import type { Storage } from '../../../logic/storage';
import { createInMemoryStorage } from '../../../logic/storage';
import type { EditorComponents, SdkComponents } from '../../components';
import { EditorComponentNames } from '../../components';
import { createOperations } from '../../operations';
import { ROOT } from '../../tree';
import { createLevelSession } from '../session';
import { LIBRARY_DIR } from './store';

const encode = (text: string) => Buffer.from(new TextEncoder().encode(text));

/** A folder of the user next to the one of the scene, as the Creator Hub serves them. */
function withShared(own: Storage, shared: Storage): Storage {
  const of = (path: string) => (/^(~my-levels|custom)(\/|$)/.test(path) ? shared : own);
  return {
    readFile: path => of(path).readFile(path),
    writeFile: (path, content) => of(path).writeFile(path, content),
    exists: path => of(path).exists(path),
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
