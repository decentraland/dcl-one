import React, { useEffect, useMemo, useState } from 'react';

import { useAppSelector } from '../../redux/hooks';
import { selectAssetCatalog, selectProjectFiles, selectThumbnails } from '../../redux/app';
import { useRiggedWearableModels } from '../../hooks/catalog/useRiggedWearableModels';
import { fetchLatestCatalog, getBuiltInEmote, type Asset } from '../../lib/logic/catalog';

import ProjectView from './ProjectView';
import { buildAssetTree, buildBuiltInAnimationsFolder } from './utils';

import type { AssetNode } from './types';

import './ProjectAssetExplorer.css';

function useBuiltInEmotes(): Asset[] {
  const [assets, setAssets] = useState<Asset[]>([]);
  useEffect(() => {
    void fetchLatestCatalog()
      .then(packs => setAssets(packs.flatMap(pack => pack.assets).filter(getBuiltInEmote)))
      .catch(() => setAssets([]));
  }, []);
  return assets;
}

// Folders first, then files, each by name.
const byKindAndName = (a: AssetNode, b: AssetNode) =>
  a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1;

/** The Local Assets tab: the whole scene folder, paths relative to it. */
function ProjectAssetExplorer() {
  const projectFiles = useAppSelector(selectProjectFiles);
  const catalog = useAppSelector(selectAssetCatalog);
  const thumbnails = useAppSelector(selectThumbnails);
  // Until the scene folder is listed (or when its host can't list it), the catalog's own files.
  const paths = useMemo(
    () => projectFiles?.paths ?? catalog?.assets.map($ => $.path) ?? [],
    [projectFiles, catalog],
  );
  const riggedWearables = useRiggedWearableModels(paths);
  const builtInEmotes = useBuiltInEmotes();
  const nodes = useMemo(() => {
    const sceneNodes = [...buildAssetTree(paths, riggedWearables).children].sort(byKindAndName);
    if (builtInEmotes.length === 0) return sceneNodes;
    return [buildBuiltInAnimationsFolder(builtInEmotes), ...sceneNodes];
  }, [paths, riggedWearables, builtInEmotes]);

  return (
    <ProjectView
      nodes={nodes}
      thumbnails={thumbnails}
    />
  );
}

export default React.memo(ProjectAssetExplorer);
