export type FileSize = {
  path: string;
  size: number; // in bytes
};

export type AssetFile = {
  path: string;
  size: number; // in bytes
  unused: boolean;
  usedByCode?: boolean;
};

export type ScanResult = {
  assets: AssetFile[];
  codeScanned: boolean;
};

export type Props = {
  isOpen: boolean;
  assets: AssetFile[];
  codeScanned: boolean;
  isScanning: boolean;
  selectedAssets: Set<string>;
  onClose: () => void;
  onScan: () => void;
  onSelect: (asset: string) => void;
  onSelectAll: (selectAll: boolean) => void;
};
