import { useCallback, useMemo, useState } from 'react';

import { removeBasePath } from '../lib/logic/remove-base-path';
import { transformBase64ResourceToBinary, withAssetDir } from '../lib/data-layer/host/fs-utils';
import { importAsset, saveThumbnail } from '../redux/data-layer';
import { useAppDispatch, useAppSelector } from '../redux/hooks';
import { selectAssetCatalog, updateAssetCatalog } from '../redux/app';

import {
  processAssets,
  assetsAreValid,
  formatFileName,
  convertAssetToBinary,
  buildAssetPath,
} from '../components/ImportAsset/utils';
import type { Asset, ValidationError } from '../components/ImportAsset/types';

export interface UseAssetImportOptions {
  onImportComplete?: (paths: string[]) => void;
  onImportError?: (error: Error) => void;
  onCancel?: () => void;
  multiple?: boolean;
  acceptExtensions?: string[];
  /** Extra per-file check; a returned error marks the asset invalid so the import is refused */
  validateFile?: (file: File) => Promise<ValidationError>;
}

export interface UseAssetImportReturn {
  isModalOpen: boolean;
  isImporting: boolean;
  pendingAssets: Asset[];
  areAssetsValid: boolean;
  importError: string | null;
  startImport: (files: File[]) => Promise<void>;
  submitImport: (assets: Asset[]) => Promise<void>;
  cancelImport: () => void;
  isNameAvailable: (asset: Asset, fileName: string) => boolean;
}

export function useAssetImport(options: UseAssetImportOptions = {}): UseAssetImportReturn {
  const {
    onImportComplete,
    onImportError,
    onCancel,
    multiple = true,
    acceptExtensions,
    validateFile,
  } = options;

  const dispatch = useAppDispatch();
  const catalog = useAppSelector(selectAssetCatalog) ?? { basePath: '', assets: [] };
  const { basePath, assets } = catalog;

  const [pendingAssets, setPendingAssets] = useState<Asset[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const areAssetsValid = useMemo(() => assetsAreValid(pendingAssets), [pendingAssets]);

  const isNameAvailable = useCallback(
    (asset: Asset, fileName: string) => {
      return !assets.find(existingAsset => {
        const [packageName, ...otherAssetName] = removeBasePath(basePath, existingAsset.path).split(
          '/',
        );
        if (packageName === 'builder') return false;
        const assetPath = buildAssetPath(asset);
        return otherAssetName.join('/') === `${assetPath}/${fileName}`;
      });
    },
    [assets, basePath],
  );

  const startImport = useCallback(
    async (files: File[]) => {
      let filesToProcess = files;
      if (acceptExtensions?.length) {
        filesToProcess = files.filter(file =>
          acceptExtensions.some(ext => file.name.toLowerCase().endsWith(ext.toLowerCase())),
        );
      }

      if (!multiple && filesToProcess.length > 1) {
        filesToProcess = [filesToProcess[0]];
      }

      if (filesToProcess.length === 0) return;

      const processedAssets = await processAssets(filesToProcess);
      const validatedAssets = validateFile
        ? await Promise.all(
            processedAssets.map(async asset =>
              asset.error ? asset : { ...asset, error: await validateFile(asset.blob) },
            ),
          )
        : processedAssets;
      setPendingAssets(validatedAssets);
      setIsModalOpen(true);
    },
    [multiple, acceptExtensions, validateFile],
  );

  const submitImport = useCallback(
    async (assetsToImport: Asset[]) => {
      if (!assetsAreValid(assetsToImport)) return;

      setIsImporting(true);
      setImportError(null);

      try {
        const importBasePath = withAssetDir();
        const importedPaths: string[] = [];

        for (const asset of assetsToImport) {
          const content = await convertAssetToBinary(asset);
          const assetPackageName = buildAssetPath(asset);
          const assetPath = `${importBasePath}/${assetPackageName}/${formatFileName(asset)}`;

          dispatch(
            importAsset({
              content,
              basePath: importBasePath,
              assetPackageName,
              reload: true,
            }),
          );

          if (asset.thumbnail) {
            dispatch(
              saveThumbnail({
                content: new Uint8Array(transformBase64ResourceToBinary(asset.thumbnail)),
                path: `${assetPackageName}/${formatFileName(asset)}`,
              }),
            );
          }

          importedPaths.push(assetPath);
        }

        dispatch(updateAssetCatalog({ assets: catalog, customAssets: [] }));

        setPendingAssets([]);
        setIsModalOpen(false);

        onImportComplete?.(importedPaths);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Failed to import assets';
        setImportError(errorMessage);
        onImportError?.(error instanceof Error ? error : new Error(errorMessage));
      } finally {
        setIsImporting(false);
      }
    },
    [dispatch, catalog, onImportComplete, onImportError],
  );

  const cancelImport = useCallback(() => {
    setPendingAssets([]);
    setIsModalOpen(false);
    setImportError(null);
    onCancel?.();
  }, [onCancel]);

  return {
    isModalOpen,
    isImporting,
    pendingAssets,
    areAssetsValid,
    importError,
    startImport,
    submitImport,
    cancelImport,
    isNameAvailable,
  };
}
