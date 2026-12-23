import type { IEngine } from '@dcl/ecs';
import { Transform as TransformEngine } from '@dcl/ecs';

import type { DataLayerRpcClient } from '../../data-layer/types';
import { DIRECTORY, withAssetDir } from '../../data-layer/host/fs-utils';
import type { AssetPack } from '../../logic/catalog';
import { getContentsUrl, getVersionedCompositePath } from '../../logic/catalog';
import type { SdkContextValue } from '../context';
import { checkAssetCompatibility } from '../operations/add-asset/compatibility';
import { lacksMultiplayerServer } from '../operations/add-asset/multiplayer-server';
import { getSdkRequirement } from '../operations/add-asset/scene-sdk';
import { getScriptMethods } from '../script-params';
import { getSceneFiles, isScript } from './edited-files';
import type { PlacedItem } from './find';
import { findOutdatedItems, UNRECORDED_VERSION } from './find';
import type { UpdateNotice } from './plan';
import { applyUpdate, planUpdate } from './plan';

export type { PlacedItem } from './find';
export { hasOutdatedCopies } from './find';
export type { EditedFile } from './edited-files';
export { findEditedFiles } from './edited-files';
export type { UpdateNotice } from './plan';

type Sdk = Pick<SdkContextValue, 'engine' | 'events' | 'operations'>;
type DataLayer = Pick<DataLayerRpcClient, 'getFilesList' | 'importAsset' | 'removeAsset'>;
type Files = Map<string, Uint8Array>;

/** The different catalog items among `items`, which is what the creator is told about. */
export function countItems(items: readonly PlacedItem[]): number {
  return new Set(items.map(({ asset }) => asset.id)).size;
}

/** The different catalog items among `items`, with how many copies of each the scene has. */
export function groupItems(items: readonly PlacedItem[]): { name: string; copies: number }[] {
  const groups = new Map<string, { name: string; copies: number }>();
  for (const { asset } of items) {
    const { copies } = groups.get(asset.id) ?? { copies: 0 };
    groups.set(asset.id, { name: asset.name, copies: copies + 1 });
  }
  return [...groups.values()];
}

/** The outdated items of the scene whose new version this editor and the scene's SDK can run. */
export async function findUpdatableItems(
  { engine }: Pick<Sdk, 'engine'>,
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  catalog: readonly AssetPack[],
): Promise<PlacedItem[]> {
  const items = await findOutdatedItems(engine, dataLayer, catalog);
  const assets = [...new Set(items.map(({ asset }) => asset))];
  const compatible = new Set(
    (
      await Promise.all(
        assets.map(async asset => {
          const sdk = await getSdkRequirement(asset.minSdkVersion);
          return checkAssetCompatibility(asset.composite, engine, sdk).compatible ? [asset] : [];
        }),
      )
    ).flat(),
  );
  return items.filter(({ asset }) => compatible.has(asset));
}

async function downloadFile(path: string, hash: string): Promise<[string, Uint8Array]> {
  const response = await fetch(getContentsUrl(hash));
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to fetch "${path}": ${response.status}`);
  }
  return [path, new Uint8Array(await response.arrayBuffer())];
}

/** Whether a path of the catalog leads out of the folder of its item. */
const isOutsideFolder = (path: string) => /^[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(path);

/** Every file of the new version, or null when one can't be read: half an item is a broken one. */
async function downloadFiles({ asset }: PlacedItem): Promise<Files | null> {
  try {
    const files = getSceneFiles(asset);
    const outside = files.find(([path]) => isOutsideFolder(path));
    if (outside) throw new Error(`"${outside[0]}" is outside the folder of the item`);
    return new Map(await Promise.all(files.map(([path, hash]) => downloadFile(path, hash))));
  } catch (error) {
    console.error(`Failed to download the files of "${asset.name}":`, error);
    return null;
  }
}

function readMethods(files: Files): Map<string, string[]> {
  const methods = new Map<string, string[]>();
  for (const [path, content] of files) {
    if (isScript(path)) methods.set(path, getScriptMethods(new TextDecoder().decode(content)));
  }
  return methods;
}

/** What an update of `items` would do that the creator should know before taking it. */
export async function findNotices(
  engine: IEngine,
  items: readonly PlacedItem[],
): Promise<UpdateNotice[]> {
  const assets = new Map(items.map(({ asset }) => [asset.id, asset]));
  const methods = new Map<string, Map<string, string[]>>();
  await Promise.all(
    [...assets.values()].map(async ({ id, name, contents }) => {
      const scripts = Object.entries(contents).filter(([path]) => isScript(path));
      try {
        const files = await Promise.all(scripts.map(([path, hash]) => downloadFile(path, hash)));
        methods.set(id, readMethods(new Map(files)));
      } catch (error) {
        console.error(`Failed to read the scripts of "${name}":`, error);
      }
    }),
  );
  const needServer = [...assets.values()].filter(asset => lacksMultiplayerServer(engine, asset));
  return [
    ...needServer.map(({ name }) => ({ kind: 'multiplayer-server' as const, name })),
    ...planUpdate(engine, items, methods).flatMap(({ notices }) => notices),
  ];
}

/** An update failed after it wrote files, and they could not all be put back. */
export class HalfUpdatedError extends Error {}

const hasSameBytes = (a: Uint8Array, b: Uint8Array | undefined) =>
  a.length === b?.length && a.every((byte, index) => byte === b[index]);

/** Reads what `paths` hold now. `restore` puts it back once `written` took their place. */
async function backUpFiles(
  dataLayer: DataLayer,
  paths: string[],
): Promise<{ before: Files; restore: (written?: Files) => Promise<void> }> {
  const read = async (): Promise<Files> => {
    const { files } = await dataLayer.getFilesList({ paths });
    return new Map(files.filter(file => file.success).map(({ path, content }) => [path, content]));
  };
  const before = await read();
  const restore = async (written?: Files) => {
    // Only what changed: a file that could not be written can't be written back either.
    const now = written ?? (await read());
    const content: Files = new Map(
      [...before].filter(([path, file]) => !hasSameBytes(file, now.get(path))),
    );
    if (content.size) await dataLayer.importAsset({ content, basePath: '', assetPackageName: '' });
    for (const path of now.keys()) if (!before.has(path)) await dataLayer.removeAsset({ path });
  };
  return { before, restore };
}

/**
 * Where the copies of an item that were placed beside older ones may have left the composite of
 * their version. Once all are updated, the composite of the folder says the same.
 */
function getVersionedComposites({ asset, folder }: PlacedItem): string[] {
  const versions = Array.from({ length: asset.version ?? UNRECORDED_VERSION }, (_, i) => i + 1);
  return versions.map(version => `${folder}/${getVersionedCompositePath(version)}`);
}

/**
 * Updates `items` to the catalog's version: overwrites their files in the scene and brings their
 * components up to date, as one undo step. An item whose files can't all be downloaded is left
 * as it is. Returns the items that were updated. When it throws, the scene is as it was, unless
 * the error is a `HalfUpdatedError`.
 */
export async function updateItems(
  { engine, events, operations }: Sdk,
  dataLayer: DataLayer,
  items: readonly PlacedItem[],
): Promise<PlacedItem[]> {
  // Two items with one name share a folder, so a download is of one item into one folder.
  const keyOf = ({ asset, folder }: PlacedItem) => `${folder}:${asset.id}`;
  const downloads = new Map(items.map(item => [keyOf(item), item]));
  const files = new Map<string, Files>();
  await Promise.all(
    [...downloads].map(async ([key, item]) => {
      const downloaded = await downloadFiles(item);
      if (downloaded) files.set(key, downloaded);
    }),
  );

  // An item can be deleted while its files download.
  const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
  let updated = items.filter(item => files.has(keyOf(item)) && Transform.has(item.root));
  if (!updated.length) return [];

  const basePath = withAssetDir(DIRECTORY.ASSET_PACKS);
  const content: Files = new Map();
  const methods = new Map<string, Map<string, string[]>>();
  for (const item of updated) {
    const folder = item.folder.slice(basePath.length + 1);
    const itemFiles = files.get(keyOf(item))!;
    for (const [path, file] of itemFiles) content.set(`${folder}/${path}`, file);
    if (!methods.has(item.asset.id)) methods.set(item.asset.id, readMethods(itemFiles));
  }
  const newFiles: Files = new Map(
    [...content].map(([path, file]) => [`${basePath}/${path}`, file]),
  );
  const versionedComposites = [...new Set(updated.flatMap(getVersionedComposites))];
  const { before, restore: restoreFiles } = await backUpFiles(dataLayer, [
    ...newFiles.keys(),
    ...versionedComposites,
  ]);

  let hasSceneChanged = false;
  const handleChange = () => {
    hasSceneChanged = true;
  };
  events.on('change', handleChange);
  // Planned before the files are written: the host joins a write to the scene that closely follows
  // them into one undo step, and the plan of a big scene takes longer than that.
  let plans = planUpdate(engine, updated, methods);
  let written: Files | undefined;
  let revert = () => {};
  try {
    await dataLayer.importAsset({ content, basePath, assetPackageName: '' });
    written = newFiles;
    for (const path of versionedComposites) {
      if (before.has(path)) await dataLayer.removeAsset({ path });
    }
    if (hasSceneChanged) {
      updated = updated.filter(({ root }) => Transform.has(root));
      plans = planUpdate(engine, updated, methods);
    }
    if (!updated.length) {
      await restoreFiles(written);
      return [];
    }
    revert = applyUpdate(engine, plans);
    await operations.dispatch();
  } catch (error) {
    revert();
    const isRestored = await restoreFiles(written).then(
      () => true,
      cause => {
        console.error('Failed to put the files of the smart items back:', cause);
        return false;
      },
    );
    // The failed dispatch may have reached the host, so it gets the old values again. They follow
    // the files, as the new ones did, so that no undo step has only one of the two.
    if (written) await operations.dispatch().catch(() => {});
    if (isRestored) throw error;
    throw new HalfUpdatedError('Failed to update the smart items', { cause: error });
  } finally {
    events.off('change', handleChange);
  }
  return updated;
}
