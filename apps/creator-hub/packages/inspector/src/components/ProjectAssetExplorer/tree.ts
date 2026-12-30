import { t } from '../../lib/i18n';
import { Filter } from './Filters/types';
import type { AssetNode, AssetNodeFolder, AssetNodeItem, IAsset } from './types';
import { getOpenTarget, isBuiltInPath, mapAssetTypeToFilter } from './utils';
import { getParentPath } from './file-ops';

export const ROOT = t('File System');

const joinPath = (parent: string, child: string): string => {
  if (!parent) return child;
  return `${parent}/${child}`;
};

const hasSearchMatch = (name: string, searchTerm: string): boolean => {
  return !!(searchTerm && name.toLowerCase().includes(searchTerm.toLowerCase()));
};

const shouldIncludeAsset = (asset: IAsset, activeFilter: Filter): boolean => {
  if (activeFilter === Filter.All || activeFilter === Filter.Recents) {
    return true;
  }
  const assetFilter = mapAssetTypeToFilter(asset);
  return assetFilter === activeFilter;
};

export type TreeNode = Omit<AssetNode, 'children'> & { children?: string[]; matches?: string[] };

interface TreeGenerationResult {
  tree: Map<string, TreeNode>;
  filters: Set<Filter>;
}

// Main tree generation function. `nodes` are the top-level folders and files.
export const generateAssetTree = (
  nodes: AssetNode[],
  openNodes: Set<string>,
  searchTerm: string = '',
  activeFilter: Filter = Filter.All,
): TreeGenerationResult => {
  const tree = new Map<string, TreeNode>();
  const foundFilters = new Set<Filter>();
  openNodes.add(ROOT);

  // Adds `child` (at `childPath`) to the tree; true when it holds something to show.
  const processNode = (
    child: AssetNode,
    childPath: string,
    parent: AssetNodeFolder | null,
  ): boolean => {
    if (child.type === 'folder') {
      const children = child.children.filter(grandChild =>
        processNode(grandChild, joinPath(childPath, grandChild.name), child),
      );
      if (!children.length) return false;
      tree.set(childPath, {
        ...child,
        children: children.map(grandChild => joinPath(childPath, grandChild.name)),
        parent,
        matches: [],
      });
      return true;
    }
    const assetNode = child as AssetNodeItem;
    const filter = mapAssetTypeToFilter(assetNode.asset);
    if (filter) foundFilters.add(filter);
    if (!shouldIncludeAsset(assetNode.asset, activeFilter)) return false;
    tree.set(childPath, {
      ...assetNode,
      parent,
      matches: hasSearchMatch(childPath, searchTerm) ? [childPath] : [],
    });
    return true;
  };

  const rootChildren = nodes.filter(node => processNode(node, node.name, null));
  tree.set(ROOT, {
    name: ROOT,
    type: 'folder',
    parent: null,
    children: rootChildren.map(node => node.name),
  });

  return { tree, filters: foundFilters };
};

/** The folders that hold nothing but `paths`, so removing or moving those out leaves them empty. */
export function getEmptiedFolders(tree: Map<string, TreeNode>, paths: string[]): string[] {
  const leaving = new Set(paths);
  const parents = new Set(
    paths.map(getParentPath).filter(parent => parent && !leaving.has(parent)),
  );
  return [...parents].filter(parent =>
    tree.get(parent)?.children?.every(child => leaving.has(child)),
  );
}

/** The children of a node. The tree is the whole project; search and type filters never prune it. */
export const getChildren = (val: string, tree: Map<string, TreeNode>): string[] =>
  tree.get(val)?.children ?? [];

// Whether a file belongs in the results of the current search and type filter.
export const isMatch = (node: TreeNode, searchTerm: string, activeFilter: Filter): boolean => {
  const matchesFilter =
    activeFilter === Filter.All ||
    activeFilter === Filter.Recents ||
    mapAssetTypeToFilter((node as AssetNodeItem).asset) === activeFilter;
  const matchesSearch = !searchTerm || node.name.toLowerCase().includes(searchTerm.toLowerCase());
  return matchesFilter && matchesSearch;
};

/**
 * What the file area lists for `nodeId`. Without a search or type filter that is the folder's own
 * contents. With one, it is every matching file at or below the folder (the whole project when the
 * root is selected), so a filter can be narrowed by picking a folder in the tree.
 */
export const getTiles = (
  nodeId: string,
  tree: Map<string, TreeNode>,
  searchTerm: string,
  activeFilter: Filter,
): TreeNode[] => {
  // For 'all' or 'recents' with no search, just return the children or the node itself
  if ((activeFilter === Filter.All || activeFilter === Filter.Recents) && !searchTerm) {
    const node = tree.get(nodeId);
    if (!node) return [];
    if (node.type === 'asset') return [node];

    const children = node.children ?? [];
    return children.map($ => tree.get($)!);
  }

  const getAllMatchingFiles = (startNode: TreeNode): TreeNode[] => {
    if (startNode.type === 'asset') {
      return isMatch(startNode, searchTerm, activeFilter) ? [startNode] : [];
    }
    return (startNode.children || []).flatMap(childId => {
      const childNode = tree.get(childId);
      return childNode ? getAllMatchingFiles(childNode) : [];
    });
  };

  return getAllMatchingFiles(tree.get(nodeId) ?? tree.get(ROOT)!);
};

/**
 * How many files under each folder match the current search and type filter. Folders with no
 * matches are left out, so the tree can show where the results are without hiding anything.
 */
export const countMatches = (
  tree: Map<string, TreeNode>,
  searchTerm: string,
  activeFilter: Filter,
): Map<string, number> => {
  const counts = new Map<string, number>();
  const visit = (id: string): number => {
    const node = tree.get(id);
    if (!node) return 0;
    if (node.type === 'asset') return isMatch(node, searchTerm, activeFilter) ? 1 : 0;
    const total = (node.children ?? []).reduce((sum, childId) => sum + visit(childId), 0);
    if (total > 0 && id !== ROOT) counts.set(id, total);
    return total;
  };
  visit(ROOT);
  return counts;
};

/**
 * The nodes the explorer shows greyed: the assets a publish leaves out (`isUnpublished`, which
 * also covers the assets inside a folder it leaves out), and the folders holding such assets and
 * none it carries. Files that open in the code editor or the browser (code, documents, pages)
 * never grey: they don't go into an entity, so there is nothing to warn about, and a folder
 * holding only those (`design/`, `src/`) stays bright too.
 */
export function getUnpublishedNodes(
  tree: Map<string, TreeNode>,
  isUnpublished: (path: string) => boolean,
): Set<string> {
  const greyed = new Set<string>();
  const visit = (id: string): 'published' | 'unpublished' | 'none' => {
    const node = tree.get(id);
    if (!node || isBuiltInPath(id)) return 'none';
    if (node.type !== 'folder') {
      if (getOpenTarget(id)) return 'none';
      if (!isUnpublished(id)) return 'published';
      greyed.add(id);
      return 'unpublished';
    }
    const contents = (node.children ?? []).map(visit);
    const left = contents.includes('unpublished') && !contents.includes('published');
    if (left) greyed.add(id);
    if (left) return 'unpublished';
    return contents.includes('published') ? 'published' : 'none';
  };
  getChildren(ROOT, tree).forEach(visit);
  return greyed;
}
