import {
  ANIMATED_PREVIEW_PATH,
  fetchLatestCatalog,
  getAssetById,
  getCategory,
  getContentsUrl,
  isSmart,
} from '../logic/catalog';
import { withAssetDir } from '../data-layer/host/fs-utils';
import type { ToolDataLayer } from './context';
import type { ToolCatalog } from './types';

const MODEL_FILE = /\.(glb|gltf)$/i;

/** The folder a catalog drop copies an asset's files into, e.g. `pine_tree`. */
export const assetPackageName = (name: string) => name.trim().replaceAll(' ', '_').toLowerCase();

/**
 * The editor's asset-pack catalog as a tool sees it: plain models only, and an import that
 * copies a model's files exactly where a drop from the catalog would.
 */
export function createToolCatalog(dataLayer: Pick<ToolDataLayer, 'importAsset'>): ToolCatalog {
  return {
    async models(category) {
      const packs = await fetchLatestCatalog();
      return packs.flatMap(pack =>
        pack.assets
          .filter(
            asset =>
              getCategory(asset) === category.toLowerCase() &&
              !isSmart(asset) &&
              Object.keys(asset.contents).some(file => MODEL_FILE.test(file)),
          )
          .map(asset => ({
            id: asset.id,
            name: asset.name,
            category: getCategory(asset),
            thumbnail: asset.contents['thumbnail.png']
              ? getContentsUrl(asset.contents['thumbnail.png'])
              : '',
          })),
      );
    },
    async importModel(id) {
      await fetchLatestCatalog();
      const asset = getAssetById(id);
      if (!asset) throw new Error(`The catalog has no item "${id}"`);
      const model = Object.keys(asset.contents).find(file => MODEL_FILE.test(file));
      if (!model || isSmart(asset)) throw new Error(`"${asset.name}" is not a plain model`);
      const content = new Map<string, Uint8Array>();
      for (const [file, hash] of Object.entries(asset.contents)) {
        if (file === ANIMATED_PREVIEW_PATH) continue;
        const response = await fetch(getContentsUrl(hash));
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Could not download "${file}" (HTTP ${response.status})`);
        }
        content.set(file, new Uint8Array(await response.arrayBuffer()));
      }
      const pkg = assetPackageName(asset.name);
      await dataLayer.importAsset({
        content,
        basePath: withAssetDir('asset-packs'),
        assetPackageName: pkg,
      });
      return `${withAssetDir('asset-packs')}/${pkg}/${model}`;
    },
  };
}
