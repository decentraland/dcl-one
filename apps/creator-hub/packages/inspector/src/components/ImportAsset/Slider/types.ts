import type { Asset } from '../types';

export type PropTypes = {
  assets: AssetWithEmote[];
  onSubmit(assets: Asset[]): void;
  /** Closes the dialog without importing; without it the dialog offers no Cancel. */
  onCancel?(): void;
  isNameAvailable(asset: Asset, newName: string): boolean;
  isImporting?: boolean;
};

export type AssetWithEmote = Asset & { isEmote?: boolean };

export type ReportedThumbnails = Record<string, string | undefined>;
