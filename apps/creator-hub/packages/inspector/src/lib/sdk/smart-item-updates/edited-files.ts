import type { DataLayerRpcClient } from '../../data-layer/types';
import { ANIMATED_PREVIEW_PATH, COMPOSITE_PATH, getContentsUrl } from '../../logic/catalog';
import { getContentHash } from '../../utils/hash';
import { EditorComponentNames } from '../components';
import type { PlacedItem } from './find';

/** A file of the scene, in the folder of an item, that isn't as any version of the item had it. */
export type EditedFile = { item: string; path: string };

const THUMBNAIL_PATH = 'thumbnail.png';

export const isScript = (path: string) => /\.tsx?$/.test(path);

/** The files that an update of the item writes to its folder in the scene. */
export const getSceneFiles = ({ contents }: PlacedItem['asset']): [string, string][] =>
  Object.entries(contents).filter(
    ([path]) => !path.endsWith(THUMBNAIL_PATH) && path !== ANIMATED_PREVIEW_PATH,
  );

/** The files that the update replaces, and the old scripts that the new version may not run. */
function getReplacedFiles({ asset, placedFrom }: PlacedItem): string[] {
  const scripts = placedFrom?.components.find(({ name }) => name === EditorComponentNames.Script);
  const placed = Object.values(scripts?.data ?? {}).flatMap(
    ({ json }) => (json as { value?: { path: string }[] }).value ?? [],
  );
  return [
    ...new Set([
      ...getSceneFiles(asset).map(([path]) => path),
      ...placed.map(({ path }) => path.replace('{assetPath}/', '')),
    ]),
  ].filter(path => path !== COMPOSITE_PATH);
}

/** Whether the catalog ever had this file. It keeps the files of every version, by their hash. */
async function wasPublished(hash: string): Promise<boolean> {
  const { ok, status } = await fetch(getContentsUrl(hash), { method: 'HEAD' });
  if (ok) return true;
  if (status === 403 || status === 404) return false;
  throw new Error(`Failed to look for "${hash}": ${status}`);
}

/**
 * The files that the creator edited or replaced, such as a script or a model, whose changes an
 * update of `items` takes away. One that can't be told is left out: the files of the update come
 * from the same place, so it fails too.
 */
export async function findEditedFiles(
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  items: readonly PlacedItem[],
): Promise<EditedFile[]> {
  const byFolder = new Map(items.map(item => [`${item.folder}:${item.asset.id}`, item]));
  const files = [...byFolder.values()].flatMap(item =>
    getReplacedFiles(item).map(file => ({ item, file })),
  );
  const edited = await Promise.all(
    files.map(async ({ item: { asset, folder }, file }): Promise<EditedFile[]> => {
      const path = `${folder}/${file}`;
      const current = await dataLayer.getFile({ path }).catch(() => null);
      if (!current) return [];
      try {
        const hash = await getContentHash(current.content);
        const isSame = asset.contents[file] === hash || (await wasPublished(hash));
        return isSame ? [] : [{ item: asset.name, path }];
      } catch (error) {
        console.error(`Failed to tell whether "${path}" was edited:`, error);
        return [];
      }
    }),
  );
  return edited.flat();
}
