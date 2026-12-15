import type { IEngine } from '@dcl/ecs';
import { Transform as TransformEngine } from '@dcl/ecs';

import type { DataLayerRpcClient } from '../../data-layer/types';
import { DIRECTORY, withAssetDir } from '../../data-layer/host/fs-utils';
import type { AssetPack } from '../../logic/catalog';
import { ANIMATED_PREVIEW_PATH, getContentsUrl } from '../../logic/catalog';
import type { SdkContextValue } from '../context';
import { checkAssetCompatibility } from '../operations/add-asset/compatibility';
import { getSdkRequirement } from '../operations/add-asset/scene-sdk';
import { getScriptMethods } from '../script-params';
import { isScript } from './edited-scripts';
import type { PlacedItem } from './find';
import { findOutdatedItems } from './find';
import type { UpdateNotice } from './plan';
import { applyUpdate, planUpdate } from './plan';

export type { PlacedItem } from './find';
export { hasOutdatedCopies } from './find';
export type { EditedScript } from './edited-scripts';
export { findEditedScripts } from './edited-scripts';
export type { UpdateNotice } from './plan';

type Sdk = Pick<SdkContextValue, 'engine' | 'operations'>;
type DataLayer = Pick<DataLayerRpcClient, 'getFilesList' | 'importAsset' | 'removeAsset'>;
type Files = Map<string, Uint8Array>;

const THUMBNAIL_PATH = 'thumbnail.png';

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
  if (!response.ok) throw new Error(`Failed to fetch "${path}": ${response.status}`);
  return [path, new Uint8Array(await response.arrayBuffer())];
}

/** Every file of the new version, or null when one can't be read: half an item is a broken one. */
async function downloadFiles({ asset }: PlacedItem): Promise<Files | null> {
  try {
    const paths = Object.entries(asset.contents).filter(
      ([path]) => !path.endsWith(THUMBNAIL_PATH) && path !== ANIMATED_PREVIEW_PATH,
    );
    return new Map(await Promise.all(paths.map(([path, hash]) => downloadFile(path, hash))));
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
  return planUpdate(engine, items, methods).flatMap(({ notices }) => notices);
}

/** An update failed after it wrote files, and they could not all be put back. */
export class HalfUpdatedError extends Error {}

const hasSameBytes = (a: Uint8Array, b: Uint8Array | undefined) =>
  a.length === b?.length && a.every((byte, index) => byte === b[index]);

/** Reads what `paths` hold now, and returns what puts it back. */
async function backUpFiles(dataLayer: DataLayer, paths: string[]): Promise<() => Promise<void>> {
  const read = async (): Promise<Files> => {
    const { files } = await dataLayer.getFilesList({ paths });
    return new Map(files.filter(file => file.success).map(({ path, content }) => [path, content]));
  };
  const before = await read();
  return async () => {
    // Only what changed: a file that could not be written can't be written back either.
    const now = await read();
    const content: Files = new Map(
      [...before].filter(([path, file]) => !hasSameBytes(file, now.get(path))),
    );
    if (content.size) await dataLayer.importAsset({ content, basePath: '', assetPackageName: '' });
    for (const path of now.keys()) if (!before.has(path)) await dataLayer.removeAsset({ path });
  };
}

/**
 * Updates `items` to the catalog's version: overwrites their files in the scene and brings their
 * components up to date, as one undo step. An item whose files can't all be downloaded is left
 * as it is. Returns the items that were updated. When it throws, the scene is as it was, unless
 * the error is a `HalfUpdatedError`.
 */
export async function updateItems(
  { engine, operations }: Sdk,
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
  const updated = items.filter(item => files.has(keyOf(item)) && Transform.has(item.root));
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
  const restoreFiles = await backUpFiles(
    dataLayer,
    [...content.keys()].map(path => `${basePath}/${path}`),
  );
  const plans = planUpdate(engine, updated, methods);
  let revert = () => {};
  try {
    // The host joins a write to the scene that closely follows the files into one undo step.
    await dataLayer.importAsset({ content, basePath, assetPackageName: '' });
    revert = applyUpdate(engine, plans);
    await operations.dispatch();
  } catch (error) {
    revert();
    // The failed dispatch may have reached the host, so it gets the old values again.
    await operations.dispatch().catch(() => {});
    await restoreFiles().catch(cause => {
      console.error('Failed to put the files of the smart items back:', cause);
      throw new HalfUpdatedError('Failed to update the smart items', { cause: error });
    });
    throw error;
  }
  return updated;
}
