import type { Asset } from '../types';

export type PropTypes = {
  assets: AssetWithEmote[];
  onSubmit(assets: Asset[]): void;
  /** Closes the dialog without importing. */
  onCancel(): void;
  isNameAvailable(asset: Asset, newName: string): boolean;
  isImporting?: boolean;
};

export type AssetWithEmote = Asset & { isEmote?: boolean };

/** The picture each preview reported, or `undefined` for one that ended without. */
export type ReportedThumbnails = ReadonlyMap<File, string | undefined>;
