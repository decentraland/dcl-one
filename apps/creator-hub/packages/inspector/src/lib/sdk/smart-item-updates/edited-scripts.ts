import type { DataLayerRpcClient } from '../../data-layer/types';
import { getContentsUrl } from '../../logic/catalog';
import { getContentHash } from '../../utils/hash';
import { EditorComponentNames } from '../components';
import type { PlacedItem } from './find';

/** A script in the folder of an item that isn't as any version of the item had it. */
export type EditedScript = { item: string; file: string };

export const isScript = (path: string) => /\.tsx?$/.test(path);

/** The scripts of the new version, and those of the old one that it may have dropped. */
function getScripts({ asset, placedFrom }: PlacedItem): string[] {
  const scripts = placedFrom?.components.find(({ name }) => name === EditorComponentNames.Script);
  const placed = Object.values(scripts?.data ?? {}).flatMap(
    ({ json }) => (json as { value?: { path: string }[] }).value ?? [],
  );
  return [
    ...new Set([
      ...Object.keys(asset.contents),
      ...placed.map(({ path }) => path.replace('{assetPath}/', '')),
    ]),
  ].filter(isScript);
}

/** Whether the catalog ever had this file. It keeps the files of every version, by their hash. */
async function wasPublished(hash: string): Promise<boolean> {
  const { ok, status } = await fetch(getContentsUrl(hash), { method: 'HEAD' });
  if (ok) return true;
  if (status === 403 || status === 404) return false;
  throw new Error(`Failed to look for "${hash}": ${status}`);
}

/**
 * The scripts that the creator edited, whose changes an update of `items` takes away. One that
 * can't be told is left out: the files of the update come from the same place, so it fails too.
 */
export async function findEditedScripts(
  dataLayer: Pick<DataLayerRpcClient, 'getFile'>,
  items: readonly PlacedItem[],
): Promise<EditedScript[]> {
  const byFolder = new Map(items.map(item => [`${item.folder}:${item.asset.id}`, item]));
  const scripts = [...byFolder.values()].flatMap(item =>
    getScripts(item).map(file => ({ item, file })),
  );
  const edited = await Promise.all(
    scripts.map(async ({ item: { asset, folder }, file }): Promise<EditedScript[]> => {
      const script = await dataLayer.getFile({ path: `${folder}/${file}` }).catch(() => null);
      if (!script) return [];
      try {
        const hash = await getContentHash(script.content);
        const isSame = asset.contents[file] === hash || (await wasPublished(hash));
        return isSame ? [] : [{ item: asset.name, file }];
      } catch (error) {
        console.error(`Failed to tell whether "${folder}/${file}" was edited:`, error);
        return [];
      }
    }),
  );
  return edited.flat();
}
