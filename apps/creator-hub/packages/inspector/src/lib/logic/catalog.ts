import type { Catalog, AssetPack, Asset, AssetData } from '@dcl/asset-packs';
import * as _bundledCatalog from '@dcl/asset-packs/catalog.json';
import { CoreComponents } from '../sdk/components';
import { getConfig } from './config';

export type { Catalog, AssetPack, Asset, AssetData };

export type CustomAsset = AssetData & {
  resources: string[];
  thumbnail?: string;
};

export const CATEGORIES = [
  'ground',
  'utils',
  'buttons',
  'chests',
  'levers',
  'doors',
  'platforms',
  'social',
  'decorations',
  'structures',
  'buildings',
  'vehicles',
  'furniture',
  'appliances',
  'nature',
  'tiles',
  'materials',
  'year of the pig',
  'health',
  'sounds',
  'primitives',
  'pillars',
  'other',
];

const CATALOG_FETCH_TIMEOUT_MS = 10_000;

// In-memory cache populated after fetchLatestCatalog() resolves.
// Kept as a mutable ref so synchronous helpers (getAssetByModel, getAssetById)
// remain usable after the initial load without requiring async callers.
let _catalog: AssetPack[] = [];

let _catalogSource: 'remote' | 'bundled' | null = null;

let _fetchPromise: Promise<AssetPack[]> | null = null;

export function getCatalogSource(): 'remote' | 'bundled' | null {
  return _catalogSource;
}

export function fetchLatestCatalog(): Promise<AssetPack[]> {
  if (_fetchPromise) return _fetchPromise;

  const config = getConfig();
  const url = `${config.contentUrl}/asset-packs/latest/catalog.json`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CATALOG_FETCH_TIMEOUT_MS);

  _fetchPromise = fetch(url, { signal: controller.signal })
    .then(async response => {
      if (!response.ok) throw new Error(`Failed to fetch catalog: ${response.status}`);
      const data: Catalog = await response.json();
      _catalog = data.assetPacks;
      _catalogSource = 'remote';
      return _catalog;
    })
    .finally(() => clearTimeout(timeoutId))
    .catch(err => {
      // Fall back to the bundled catalog so the app always resolves.
      // This covers: pre-merge branches (latest/catalog.json not yet on CDN),
      // offline environments, and e2e CI runs without a contentUrl override.
      console.warn('Failed to fetch latest catalog, falling back to bundled version:', err);
      _catalog = (_bundledCatalog as unknown as Catalog).assetPacks;
      _catalogSource = 'bundled';
      return _catalog;
    });

  return _fetchPromise;
}

export function getContentsUrl(hash: string) {
  const config = getConfig();
  return `${config.contentUrl}/contents/${hash}`;
}

// An optional looping animated thumbnail the catalog card plays on hover (e.g. avatar
// animations). Like thumbnail.png it is catalog-only and never copied into a scene.
export const ANIMATED_PREVIEW_PATH = 'preview.webp';

export function getAnimatedPreviewUrl(asset: Asset): string | undefined {
  const hash = asset.contents[ANIMATED_PREVIEW_PATH];
  return hash ? getContentsUrl(hash) : undefined;
}

// Packs spell some categories with different capitals ("Text", "text"); one name is one group.
export function getCategory(asset: Pick<Asset, 'category'>): string {
  return (asset.category || 'other').toLowerCase();
}

export function getAssetsByCategory(assets: Asset[]) {
  const categories = new Map<string, Asset[]>(CATEGORIES.map($ => [$, []]));
  for (const asset of assets) {
    const category = getCategory(asset);
    const list = categories.get(category);
    if (list) {
      list.push(asset);
    } else {
      categories.set(category, [asset]);
    }
  }

  return categories;
}

export function isSmart(asset: Partial<Asset>) {
  const components = asset?.composite?.components ?? [];
  if (components.length > 1) {
    return true;
  } else if (components.length === 1 && components[0].name !== CoreComponents.GLTF_CONTAINER) {
    return true;
  }
  return false;
}

// An asset with nothing to spawn (e.g. an avatar animation): it is only ever used from scene
// code at runtime, so placing it imports its files and leaves the composite untouched.
export function isFileOnly(asset: Partial<Asset>) {
  return (asset?.composite?.components ?? []).length === 0;
}

// The name scene code plays a built-in avatar animation by, e.g. `triggerEmote({ predefinedEmote:
// 'wave' })`. Such assets are catalog-only: nothing is ever copied into the scene.
export function getBuiltInEmote(asset: Partial<Asset>): string | undefined {
  return asset.builtInEmote;
}

export function isGround(asset: Partial<Asset>) {
  return asset.category === 'ground';
}

export function getAssetByModel(path: string) {
  if (path.endsWith('.glb') && path.split('/').length === 4) {
    const [model, name, _] = path.split('/').reverse();
    for (const assetPack of _catalog) {
      for (const asset of assetPack.assets) {
        if (
          !!asset.contents[model] &&
          asset.name.trim().replaceAll(' ', '_').toLowerCase() === name.toLowerCase()
        ) {
          return asset;
        }
      }
    }
  }

  return null;
}

export function getAssetById(id: string) {
  for (const assetPack of _catalog) {
    for (const asset of assetPack.assets) {
      if (asset.id === id) {
        return asset;
      }
    }
  }

  return null;
}
