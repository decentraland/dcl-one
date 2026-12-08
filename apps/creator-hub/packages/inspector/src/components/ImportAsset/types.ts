import type { ValidationResult as Gltf } from '@dcl/gltf-validator-ts';
import type { TreeNode } from '../ProjectAssetExplorer/ProjectView';
import type { Props as DropdownProps } from '../ui/Dropdown/types';

export type {
  ValidationResult as Gltf,
  ValidationInfo as GltfInfo,
  Resource as GltfResource,
  Issues as GltfIssues,
  ValidationMessage as GltfMessage,
} from '@dcl/gltf-validator-ts';

export type BaseAsset = {
  blob: File;
  name: string;
  extension: string;
  error?: ValidationError;
  thumbnail?: string;
};

export type ModelAsset = BaseAsset & {
  gltf: Gltf;
  buffers: BaseAsset[];
  images: BaseAsset[];
};

export type Asset = ModelAsset | BaseAsset;

export type ValidationError =
  | {
      type: 'size' | 'type' | 'name' | 'model' | 'dimensions';
      message: string;
    }
  | undefined;

export type AssetType = 'Models' | 'Images' | 'Audio' | 'Video' | 'Scripts' | 'Other';

export const isModelAsset = (asset: Asset): asset is ModelAsset => {
  const _asset = asset as any;
  return _asset.buffers && _asset.images;
};

// this interface is specific to our implementation and not available in gltf-validator-ts
export interface GltfImage {
  width: number;
  height: number;
  format: string;
  primaries: string;
  transfer: string;
  bits: number;
}

export type ImportAssetMode = 'wrapper' | 'field';

interface BaseProps {
  multiple?: boolean;
  accept?: string[];
  disabled?: boolean;
  onImportComplete?: (paths: string[]) => void;
  validateFile?: (file: File) => Promise<ValidationError>;
}

export interface WrapperModeProps extends BaseProps {
  mode?: 'wrapper';
  children?: React.ReactNode;
  onSave?: () => void;
}

export interface FieldModeProps extends BaseProps {
  mode: 'field';
  value?: string | number;
  label?: React.ReactNode;
  error?: string;
  className?: string;
  options?: DropdownProps['options'];
  onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onDrop?: (path: string) => void;
  acceptURLs?: boolean;
  showFileExplorer?: boolean;
  allowCatalogDrop?: boolean;
  isValidFile?: (node: TreeNode) => boolean;
  openFileExplorerOnMount?: boolean;
  children?: never;
}

export type ImportAssetProps = WrapperModeProps | FieldModeProps;

export function isFieldMode(props: ImportAssetProps): props is FieldModeProps {
  return props.mode === 'field';
}

export function isWrapperMode(props: ImportAssetProps): props is WrapperModeProps {
  return props.mode !== 'field';
}
