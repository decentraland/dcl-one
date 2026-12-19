import type { Asset } from '../types';

export type PropTypes = {
  assets: AssetWithEmote[];
  onSubmit(assets: Asset[]): void;
  /** Closes the dialog without importing. */
  onCancel(): void;
  isNameAvailable(asset: Asset, newName: string): boolean;
  isImporting?: boolean;
  /** The size of the tools a texture resize downloads first, when the host lacks them. */
  textureToolsDownloadMb?: number;
};

export type AssetWithEmote = Asset & { isEmote?: boolean };

/** The picture each preview reported, or `undefined` for one that ended without. */
export type ReportedThumbnails = ReadonlyMap<File, string | undefined>;
