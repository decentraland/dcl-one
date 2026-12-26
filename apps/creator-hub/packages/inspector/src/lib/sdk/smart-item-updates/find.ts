import type { Entity, IEngine } from '@dcl/ecs';
import { Transform as TransformEngine } from '@dcl/ecs';
import type { AssetComposite } from '@dcl/asset-packs';

import { DIRECTORY, withAssetDir } from '../../data-layer/host/fs-utils';
import type { DataLayerRpcClient } from '../../data-layer/types';
import type { Asset, AssetPack } from '../../logic/catalog';
import { COMPOSITE_PATH, getAssetFolderName, getVersionedCompositePath } from '../../logic/catalog';
import type { EditorComponents, SdkComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { findCopy } from '../blueprints/copies';
import { cleanComposite, matchEntities, readEntities, similarity } from './composite';

/** The version of an item placed before items recorded theirs. */
export const UNRECORDED_VERSION = 1;

/** Above any real version. An update goes through the versions before it, so a wrong one stalls it. */
const MAX_VERSION = 1000;

/** A copy of an outdated item in the scene. */
export type PlacedItem = {
  root: Entity;
  asset: Asset;
  /** Where its files are, e.g. `assets/asset-packs/red_button`. */
  folder: string;
  version: number;
  /** The composite it was placed from, or null when the scene doesn't have it. */
  placedFrom: AssetComposite | null;
};

/** The item an entity is from. `recorded`: the entity says so itself, so it isn't a guess. */
type Source = { asset: Asset; folder: string; recorded: boolean };

const ASSET_PACKS_DIR = `${withAssetDir(DIRECTORY.ASSET_PACKS)}/`;

/** The catalog items with a version that a scene can fall behind on. */
function getUpdatableAssets(catalog: readonly Pick<AssetPack, 'assets'>[]): Asset[] {
  return catalog
    .flatMap(pack => pack.assets)
    .filter(
      ({ version = UNRECORDED_VERSION }) =>
        Number.isInteger(version) && version > UNRECORDED_VERSION && version <= MAX_VERSION,
    );
}

/** The catalog files an entity uses, with the ones that say most about what it is first. */
function getFiles(engine: IEngine, entity: Entity): string[] {
  const value = <T>(name: string) =>
    engine.getComponentOrNull(name) as { getOrNull(entity: Entity): T | null } | null;
  const read = <T>(name: string) => value<T>(name)?.getOrNull(entity);
  return [
    read<{ src: string }>(CoreComponents.GLTF_CONTAINER)?.src,
    read<{ src: string }>(EditorComponentNames.Placeholder)?.src,
    ...(read<{ value: { path: string }[] }>(EditorComponentNames.Script)?.value ?? []).map(
      script => script.path,
    ),
    read<{ audioClipUrl: string }>(CoreComponents.AUDIO_SOURCE)?.audioClipUrl,
  ].filter((path): path is string => !!path?.startsWith(ASSET_PACKS_DIR));
}

function createSourceLookup(engine: IEngine, assets: readonly Asset[]) {
  const SmartItem = engine.getComponent(
    EditorComponentNames.SmartItem,
  ) as EditorComponents['SmartItem'];
  const Config = engine.getComponent(EditorComponentNames.Config) as EditorComponents['Config'];
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const byFolder = new Map<string, Asset[]>();
  for (const asset of assets) {
    const name = getAssetFolderName(asset);
    byFolder.set(name, [...(byFolder.get(name) ?? []), asset]);
  }

  // A name with a slash, such as "Open/Closed Sign", makes a folder inside another.
  const depth = Math.max(0, ...[...byFolder.keys()].map(name => name.split('/').length));
  const findByFile = (path: string): { asset: Asset; folder: string } | null => {
    const parts = path.slice(ASSET_PACKS_DIR.length).split('/');
    for (let length = Math.min(depth, parts.length - 1); length > 0; length--) {
      const name = parts.slice(0, length).join('/');
      const named = byFolder.get(name.toLowerCase());
      if (!named) continue;
      // Two items can have one name, so the one that ships this file is the better guess.
      const file = parts.slice(length).join('/');
      const asset = named.find(({ contents }) => file in contents) ?? named[0];
      return { asset, folder: `${ASSET_PACKS_DIR}${name}` };
    }
    return null;
  };

  return (entity: Entity): Source | null => {
    const recordedId = SmartItem.getOrNull(entity)?.assetId;
    const id = recordedId ?? Config.getOrNull(entity)?.assetId;
    const byFile = getFiles(engine, entity)
      .map(findByFile)
      .find(found => found !== null);
    if (!id) return byFile ? { ...byFile, recorded: false } : null;
    const asset = byId.get(id);
    if (!asset) return null;
    const folder = byFile?.folder ?? `${ASSET_PACKS_DIR}${getAssetFolderName(asset)}`;
    return { asset, folder, recorded: !!recordedId };
  };
}

function parseComposite(content: Uint8Array): AssetComposite | null {
  try {
    const composite = JSON.parse(new TextDecoder().decode(content));
    return Array.isArray(composite?.components) ? cleanComposite(composite) : null;
  } catch {
    return null;
  }
}

/** The composite at each path, through a method every data-layer host has. */
async function readComposites(
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  paths: Iterable<string>,
): Promise<Map<string, AssetComposite>> {
  const composites = new Map<string, AssetComposite>();
  await Promise.all(
    [...new Set(paths)].map(async path => {
      const composite = await dataLayer.getFile({ path }).then(
        ({ content }) => parseComposite(content),
        () => null,
      );
      if (composite) composites.set(path, composite);
    }),
  );
  return composites;
}

/** The entities of the scene from the top down, without the ones inside a custom item. */
function walkScene(engine: IEngine): Entity[] {
  const Transform = engine.getComponent(TransformEngine.componentId) as SdkComponents['Transform'];
  const CustomAsset = engine.getComponent(
    EditorComponentNames.CustomAsset,
  ) as EditorComponents['CustomAsset'];
  const children = new Map<Entity, Entity[]>();
  for (const [entity, { parent }] of engine.getEntitiesWith(Transform)) {
    const key = (parent ?? engine.RootEntity) as Entity;
    children.set(key, [...(children.get(key) ?? []), entity]);
  }
  // An item kept in no tree, such as one without a Transform, can't be one that was placed.
  const walked = new Set<Entity>();
  const queue = [...(children.get(engine.RootEntity) ?? [])];
  for (let entity = queue.shift(); entity !== undefined; entity = queue.shift()) {
    // The items of a blueprint are the blueprint's, whatever copy they are in.
    if (walked.has(entity) || CustomAsset.has(entity) || findCopy(engine, entity)) continue;
    walked.add(entity);
    queue.push(...(children.get(entity) ?? []));
  }
  return [...walked];
}

/**
 * The placed items whose catalog version is higher than the one they were placed from. That
 * version is the one recorded on the item, else the one of the composite in its folder, else 1.
 */
export async function findOutdatedItems(
  engine: IEngine,
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  catalog: readonly Pick<AssetPack, 'assets'>[],
): Promise<PlacedItem[]> {
  const assets = getUpdatableAssets(catalog);
  if (!assets.length) return [];

  const getSource = createSourceLookup(engine, assets);
  const sources = walkScene(engine).flatMap(entity => {
    const source = getSource(entity);
    return source ? [{ entity, ...source }] : [];
  });
  const compositePath = (folder: string) => `${folder}/${COMPOSITE_PATH}`;
  const composites = await readComposites(
    dataLayer,
    sources.map(({ folder }) => compositePath(folder)),
  );

  const SmartItem = engine.getComponent(
    EditorComponentNames.SmartItem,
  ) as EditorComponents['SmartItem'];
  const Transform = engine.getComponent(TransformEngine.componentId) as SdkComponents['Transform'];
  // A copy placed beside older ones has the composite of its version in a file of its own.
  const versionedPath = (folder: string, entity: Entity) => {
    const version = SmartItem.getOrNull(entity)?.version;
    const isInFolder = version === composites.get(compositePath(folder))?.version;
    return version === undefined || isInFolder
      ? null
      : `${folder}/${getVersionedCompositePath(version)}`;
  };
  const versioned = await readComposites(
    dataLayer,
    sources.flatMap(({ entity, folder }) => versionedPath(folder, entity) ?? []),
  );
  const partOfItem = new Set<Entity>();
  const outdated: PlacedItem[] = [];
  for (const { entity, asset, folder, recorded } of sources) {
    // The scene may have changed while the files were read.
    if (partOfItem.has(entity) || !getSource(entity)) continue;
    const inFolder = composites.get(compositePath(folder));
    const placedFrom = versioned.get(versionedPath(folder, entity) ?? '') ?? inFolder ?? null;
    const composite = placedFrom ?? cleanComposite(asset.composite);
    const [{ components }] = readEntities(composite);
    // A root with nothing of its own is recognised by its parts.
    const root = recorded || components.length ? entity : Transform.getOrNull(entity)?.parent;
    if (!root || partOfItem.has(root)) continue;
    // A model of the item used on its own shares the item's files and nothing else.
    if (!recorded && similarity(engine, root, components) < 0.5) continue;
    const parts = [...matchEntities(engine, composite, root).values()];
    if (!parts.includes(entity)) continue;
    for (const part of parts) partOfItem.add(part);

    const version = SmartItem.getOrNull(root)?.version ?? inFolder?.version ?? UNRECORDED_VERSION;
    if (version >= (asset.version ?? UNRECORDED_VERSION)) continue;
    // The defaults of another version are not those of this copy.
    const isPlacedFrom = version === (placedFrom?.version ?? UNRECORDED_VERSION);
    outdated.push({ root, asset, folder, version, placedFrom: isPlacedFrom ? placedFrom : null });
  }
  return outdated;
}

/**
 * Whether the scene has copies of `asset` from an older version than the catalog's. Their folder
 * has to keep the composite they came from: it is what says they are outdated, and what their
 * values are compared with when they are updated. That of a new copy goes to a path of its own
 * (`getVersionedCompositePath`).
 */
export async function hasOutdatedCopies(
  engine: IEngine,
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  asset: Asset,
): Promise<boolean> {
  return (await findOutdatedItems(engine, dataLayer, [{ assets: [asset] }])).length > 0;
}
