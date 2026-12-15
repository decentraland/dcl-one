import { Transform as TransformEngine } from '@dcl/ecs';

import type { DataLayerRpcClient } from '../../data-layer/types';
import { DIRECTORY, withAssetDir } from '../../data-layer/host/fs-utils';
import type { AssetPack } from '../../logic/catalog';
import { ANIMATED_PREVIEW_PATH, getContentsUrl } from '../../logic/catalog';
import type { SdkContextValue } from '../context';
import { checkAssetCompatibility } from '../operations/add-asset/compatibility';
import { getSdkRequirement } from '../operations/add-asset/scene-sdk';
import type { PlacedItem } from './find';
import { findOutdatedItems } from './find';
import { applyUpdate, planUpdate } from './plan';

export type { PlacedItem } from './find';
export { hasOutdatedCopies } from './find';
export type { EditedScript } from './edited-scripts';
export { findEditedScripts } from './edited-scripts';
export type { UpdateNotice } from './plan';
export { planUpdate } from './plan';

type Sdk = Pick<SdkContextValue, 'engine' | 'operations'>;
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

/** Every file of the new version, or null when one can't be read: half an item is a broken one. */
async function downloadFiles({ asset }: PlacedItem): Promise<Files | null> {
  try {
    const paths = Object.entries(asset.contents).filter(
      ([path]) => !path.endsWith(THUMBNAIL_PATH) && path !== ANIMATED_PREVIEW_PATH,
    );
    return new Map(
      await Promise.all(
        paths.map(async ([path, hash]): Promise<[string, Uint8Array]> => {
          const response = await fetch(getContentsUrl(hash));
          if (!response.ok) throw new Error(`Failed to fetch "${path}": ${response.status}`);
          return [path, new Uint8Array(await response.arrayBuffer())];
        }),
      ),
    );
  } catch (error) {
    console.error(`Failed to download the files of "${asset.name}":`, error);
    return null;
  }
}

/**
 * Updates `items` to the catalog's version: overwrites their files in the scene and brings their
 * components up to date, as one undo step. An item whose files can't all be downloaded is left
 * as it is. Returns the items that were updated.
 */
export async function updateItems(
  { engine, operations }: Sdk,
  dataLayer: Pick<DataLayerRpcClient, 'importAsset'>,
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
  for (const item of updated) {
    const folder = item.folder.slice(basePath.length + 1);
    for (const [path, file] of files.get(keyOf(item))!) content.set(`${folder}/${path}`, file);
  }
  const plans = planUpdate(engine, updated);
  // The host joins a write to the scene that closely follows the files into one undo step.
  await dataLayer.importAsset({ content, basePath, assetPackageName: '' });
  applyUpdate(engine, plans);
  await operations.dispatch();
  return updated;
}
