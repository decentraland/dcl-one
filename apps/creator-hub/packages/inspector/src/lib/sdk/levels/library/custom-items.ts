import type { Entity, IEngine } from '@dcl/ecs';
import type { Script } from '@dcl/asset-packs';
import {
  ComponentName,
  mapEntityReferences,
  readScriptInputs,
  type AssetComposite,
} from '@dcl/asset-packs';

import { t } from '../../../i18n';
import { mapAnimationsToStates } from '../../../../components/EntityInspector/AnimatorInspector/utils';
import { DIRECTORY } from '../../../data-layer/host/fs-utils';
import { isOutside } from '../../../utils/path-utils';
import { createEngineContext } from '../../../data-layer/host/utils/engine';
import type { FileSystemInterface } from '../../../data-layer/types';
import type { AssetData } from '../../../logic/catalog';
import { parseGltfAnimationNames } from '../../../renderer/bevy/gltf-animations';
import type { EditorComponents, SdkComponents } from '../../components';
import { CoreComponents, EditorComponentNames } from '../../components';
import { createEnumEntityId } from '../../enum-entity';
import { addAsset } from '../../operations/add-asset';
import { buildLevel, selectParts } from '../create';
import type { CompositeJson } from '../format';
import { FIRST_PART } from '../format';
import { migrateComponents } from '../level';
import { readInputs, refreshInputs } from '../scripts';
import type { ReadFile, ToPath } from './find-files';
import { isAddress, LevelFilesError } from './find-files';
import { createSceneReader } from './incoming';
import type { LevelPackage } from './package';
import { ASSET_PATH, packLevel } from './package';

/** An item of the time before levels. Nothing here changes one: older editors still use them. */
export type CustomItem = {
  id: string;
  name: string;
  folder: string;
  /** Why it can't even be opened. */
  problem?: string;
};

export type ConvertedItem = {
  content: LevelPackage;
  /** It named entities of the scene it was made in, which no other scene has. */
  hasLostReferences: boolean;
};

const DATA_NAME = 'data.json';
const COMPOSITE_NAME = 'composite.json';
const THUMBNAIL_NAME = 'thumbnail.png';
const UNREADABLE = t('Its files can’t be read');

const pathOf = (folder: string, name: string) => `${DIRECTORY.CUSTOM}/${folder}/${name}`;

const readJson = async (fs: FileSystemInterface, path: string): Promise<unknown> =>
  JSON.parse(new TextDecoder().decode(await fs.readFile(path)));

/** By the id that an item got, the folder it was in then. */
type KnownItems = Readonly<Record<string, { folder: string }>>;

// A folder that was copied by hand is another item, and has the same id in its file.
const getCopyId = ({ id, folder }: CustomItem) => `${id}-${folder}`;

/**
 * Every item, also the ones that can't be used. One of `known` keeps its id, whatever copies of its
 * folder there are since.
 */
export async function listCustomItems(
  fs: FileSystemInterface,
  known: KnownItems = {},
): Promise<CustomItem[]> {
  if (!(await fs.existFile(DIRECTORY.CUSTOM))) return [];
  const folders = (await fs.readdir(DIRECTORY.CUSTOM))
    .filter(({ name, isDirectory }) => isDirectory && !name.startsWith('.'))
    .map(({ name }) => name)
    .sort();
  const found = await Promise.all(
    folders.map(async (folder): Promise<CustomItem | null> => {
      // An item gets this file last. Without it, it was never listed either.
      if (!(await fs.existFile(pathOf(folder, DATA_NAME)))) return null;
      try {
        const { id, name } = (await readJson(fs, pathOf(folder, DATA_NAME))) as AssetData;
        if (typeof id !== 'string' || !id || typeof name !== 'string') throw new Error(UNREADABLE);
        return { id, name: name.trim() || folder, folder };
      } catch (error) {
        console.error(`Failed to read the custom item "${folder}":`, error);
        return { id: `folder:${folder}`, name: folder, folder, problem: UNREADABLE };
      }
    }),
  );
  const items = found.filter(item => item !== null);
  const ids = new Map<string, string>();
  for (const [id, { folder }] of Object.entries(known)) {
    const item = items.find(other => other.folder === folder);
    // The folder can have another item by now.
    if (item && (item.problem || id === item.id || id === getCopyId(item))) ids.set(folder, id);
  }
  const taken = new Set(ids.values());
  return items.map(item => {
    const id = ids.get(item.folder) ?? (taken.has(item.id) ? getCopyId(item) : item.id);
    taken.add(id);
    return { ...item, id };
  });
}

export async function readThumbnail(
  fs: FileSystemInterface,
  { folder }: CustomItem,
): Promise<Uint8Array | null> {
  return createSceneReader(fs)(pathOf(folder, THUMBNAIL_NAME));
}

async function readComposite(
  fs: FileSystemInterface,
  { folder }: CustomItem,
): Promise<AssetComposite> {
  const composite = await readJson(fs, pathOf(folder, COMPOSITE_NAME)).catch(cause => {
    throw new LevelFilesError(UNREADABLE, { cause });
  });
  const { components } = (composite ?? {}) as Partial<AssetComposite>;
  if (
    !Array.isArray(components) ||
    !components.some(({ data }) => Object.keys(data ?? {}).length)
  ) {
    throw new LevelFilesError(t('There is nothing in it'));
  }
  return composite as AssetComposite;
}

/** Placing an item leaves out what the editor doesn't know, without a word. */
function checkComponents(engine: IEngine, { components }: AssetComposite) {
  const check = (name: string | number) => {
    if (engine.getComponentOrNull(name as string)) return;
    throw new LevelFilesError(
      t('It uses “{name}”, which this version of the editor doesn’t know', { name }),
    );
  };
  for (const { name, data } of components) {
    check(name);
    if (name !== CoreComponents.SYNC_COMPONENTS) continue;
    for (const { json } of Object.values(data))
      (json.value ?? json.componentIds ?? []).forEach(check);
  }
}

/** What the editor does with a model that is dropped into a scene, so that it stands still. */
async function addAnimator(engine: IEngine, entity: Entity, read: ReadFile) {
  const Animator = engine.getComponent(CoreComponents.ANIMATOR) as SdkComponents['Animator'];
  const GltfContainer = engine.getComponent(
    CoreComponents.GLTF_CONTAINER,
  ) as SdkComponents['GltfContainer'];
  const { src } = GltfContainer.getOrNull(entity) ?? {};
  if (!src?.startsWith(ASSET_PATH) || Animator.has(entity)) return;
  const model = await read(src.slice(ASSET_PATH.length));
  const names = model ? parseGltfAnimationNames(model) : [];
  if (!names.length) return;
  Animator.create(entity, { states: mapAnimationsToStates(names.map(name => ({ name }))) });
}

/** Never an entity of the item, so it is left out as what a level names outside of it. */
const GONE = 0xffff as Entity;

/**
 * The composite with no entity of the scene that the item was made in. Items keep such numbers as
 * they were, and in another scene they would stand for any entity.
 */
function clearReferences(engine: IEngine, composite: AssetComposite) {
  let hasLostReferences = false;
  const scripts = composite.components.find(({ name }) => name === ComponentName.SCRIPT);
  const methods = readScriptInputs(() =>
    Object.values(scripts?.data ?? {}).map(({ json }) => json as Script),
  );
  const components = composite.components.map(component => {
    // The parents are the item's own numbers.
    if (component.name === CoreComponents.TRANSFORM) return component;
    const definition = engine.getComponent(component.name);
    const data = Object.fromEntries(
      Object.entries(component.data).map(([entity, { json }]) => {
        const clear = (target: Entity) => {
          if ((target as number) < FIRST_PART) return undefined;
          hasLostReferences = true;
          return GONE;
        };
        return [entity, { json: mapEntityReferences(definition, json, clear, methods) }];
      }),
    );
    return { ...component, data };
  });
  return { composite: { ...composite, components }, hasLostReferences };
}

/** Throws when a value of the item didn't make it into the engine, which has nothing else in it. */
function checkValues(engine: IEngine, { components }: AssetComposite) {
  for (const { name, data } of components) {
    const count = [...engine.getEntitiesWith(engine.getComponent(name))].length;
    if (count < Object.keys(data).length) {
      throw new LevelFilesError(t('Its “{name}” has a value that the editor can’t read', { name }));
    }
  }
}

const toItemPath: ToPath = (text, kind) => {
  if (text.startsWith(ASSET_PATH)) return text.slice(ASSET_PATH.length);
  // A file that didn't come along with the item, so it is missing wherever that isn't by chance.
  return kind === 'file' && text && !isAddress(text) ? text : null;
};

/**
 * Makes a level of the item, with the id of the item. It has what placing the item gives, which is
 * how it is made. Throws a `LevelFilesError` when that is not all of it.
 */
export async function convertCustomItem(
  fs: FileSystemInterface,
  item: CustomItem,
): Promise<ConvertedItem> {
  const { id, name, folder, problem } = item;
  if (problem) throw new LevelFilesError(problem);
  const { engine } = createEngineContext();
  const source = await readComposite(fs, item);
  checkComponents(engine, source);
  const { composite, hasLostReferences } = clearReferences(engine, source);

  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  const CustomAsset = engine.getComponent(
    EditorComponentNames.CustomAsset,
  ) as EditorComponents['CustomAsset'];
  Nodes.createOrReplace(engine.RootEntity, {
    value: [{ entity: engine.RootEntity, children: [] }],
  });
  const top = addAsset(engine)(
    engine.RootEntity,
    '',
    name,
    { x: 0, y: 0, z: 0 },
    ASSET_PATH.slice(0, -1),
    createEnumEntityId(engine),
    composite,
    id,
    true,
  );
  checkValues(engine, composite);
  CustomAsset.deleteFrom(top);
  migrateComponents(engine, composite as unknown as CompositeJson);

  const readScene = createSceneReader(fs);
  const read: ReadFile = async path =>
    isOutside(path) ? null : await readScene(pathOf(folder, path));
  await addAnimator(engine, top, read);
  // A scene does the same with its levels when it opens. This one would differ from it otherwise.
  const getFilesList = async ({ paths }: { paths: string[] }) => ({
    files: await Promise.all(
      paths.map(async path => {
        const content = await read(path.slice(ASSET_PATH.length));
        return { path, content: content ?? new Uint8Array(), success: !!content };
      }),
    ),
  });
  refreshInputs(engine, await readInputs({ getFilesList } as never, [engine]));

  const { level } = buildLevel(engine, selectParts(engine, [top]), { id, name, path: '' });
  const content = await packLevel(new Map([[id, level]]), id, read, toItemPath);
  return { content, hasLostReferences };
}
