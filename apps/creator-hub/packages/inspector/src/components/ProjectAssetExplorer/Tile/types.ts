import type React from 'react';
import type { TreeNode } from '../ProjectView';
import type { AssetNodeItem } from '../types';

/** A menu action that leaves a file out of the published scene, or brings it back. */
export type PublishAction = {
  /** Whether the action brings the file back (it is left out now). */
  published: boolean;
  label: string;
  run: () => Promise<void>;
};

export interface Props {
  valueId: string;
  value?: TreeNode;
  getDragContext: () => unknown;
  /** Single click: selects the card (Ctrl/Cmd toggles it, Shift selects a range). */
  onClick: (event: React.MouseEvent) => void;
  /** Double click: opens folders and mentions files in the AI assistant. */
  onSelect: () => void;
  onRemove: (value: string) => void;
  onRename: (value: string, newName: string) => void;
  onDuplicate: (value: string) => void;
  onCopyRelativePath: (value: string) => void;
  onCopyFileName: (value: string) => void;
  /** Items the context menu acts on: the whole selection when this card is part of it. */
  actionCount?: number;
  /** Paths a drag that starts on this card carries: the selection when the card is in it. */
  getDragItems: (value: string) => string[];
  /** Drop of other cards / tree rows onto a folder card, which moves them inside it. */
  onDropItems: (items: string[], folder: string) => void;
  selected?: boolean;
  /** The scene's own files and the built-in animations: no rename, move, duplicate or delete. */
  readOnly?: boolean;
  /** A folder that takes cards dropped on it (a fixed folder does; the scene's own does not). */
  acceptsDrops?: boolean;
  /** Left out when the scene is published (`.dclignore`): shown greyed, still usable. */
  unpublished?: boolean;
  /** The menu's "leave out / include when publishing" action for this card, when there is one. */
  getPublishAction?: (value: string) => PublishAction | undefined;
  dndType: string;
  /** Saved thumbnail for a model, when there is one. */
  thumbnail?: Uint8Array | null;
  /** True while a thumbnail for this model is still being generated. */
  thumbnailPending?: boolean;
  getAnimatedThumbnail?: (value: AssetNodeItem) => Promise<Uint8Array | undefined>;
}
