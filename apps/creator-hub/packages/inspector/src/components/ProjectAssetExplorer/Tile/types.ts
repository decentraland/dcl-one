import type React from 'react';
import type { TreeNode } from '../ProjectView';
import type { AssetNodeItem } from '../types';

export interface Props {
  valueId: string;
  value?: TreeNode;
  getDragContext: () => unknown;
  onClick: (event: React.MouseEvent) => void;
  onSelect: () => void;
  onRemove: (value: string) => void;
  onRename: (value: string, newName: string) => void;
  onDuplicate: (value: string) => void;
  onCopyRelativePath: (value: string) => void;
  onCopyFileName: (value: string) => void;
  actionCount?: number;
  getDragItems: (value: string) => string[];
  onDropItems: (items: string[], folder: string) => void;
  selected?: boolean;
  readOnly?: boolean;
  dndType: string;
  thumbnail?: Uint8Array | null;
  thumbnailPending?: boolean;
  getAnimatedThumbnail?: (value: AssetNodeItem) => Promise<Uint8Array | undefined>;
}
