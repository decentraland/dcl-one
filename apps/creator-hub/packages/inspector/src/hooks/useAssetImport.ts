import { useCallback, useMemo, useState } from 'react';

import { removeBasePath } from '../lib/logic/remove-base-path';
import { transformBase64ResourceToBinary, withAssetDir } from '../lib/data-layer/host/fs-utils';
import { importAsset, saveThumbnail } from '../redux/data-layer';
import { useAppDispatch, useAppSelector } from '../redux/hooks';
import { useSnackbar } from './useSnackbar';
import { modelImportStarted, selectAssetCatalog, updateAssetCatalog } from '../redux/app';

import {
  processAssets,
  assetsAreValid,
  formatFileName,
  convertAssetToBinary,
  buildAssetPath,
} from '../components/ImportAsset/utils';
import { isModelAsset } from '../components/ImportAsset/types';
import type { Asset, ValidationError } from '../components/ImportAsset/types';
import {
  getTextureTools,
  resizeModelTextures,
  RESIZE_TIMEOUT_MS,
  TOOLS_DOWNLOAD_TIMEOUT_MS,
} from '../components/ImportAsset/textures';

/**
 * The asset as it is imported: a model whose textures break the size constraints has them
 * resized, which the dialog announced before the import was confirmed. A model that cannot be
 * resized imports as it was dropped, so one bad texture does not lose the whole import, and
 * `onFailed` is told so the creator learns the dialog's promise was not kept.
 */
async function withFittingTextures(
  asset: Asset,
  timeoutMs: number,
  onFailed: (name: string) => void,
) {
  if (!isModelAsset(asset) || !asset.textureIssues?.length) return asset;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Nothing else ends a request the host never answers, and the dialog cannot be closed while
    // it imports. An answer that comes after the time is up is dropped.
    return await Promise.race([
      resizeModelTextures(asset),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('The resize took too long')), timeoutMs);
      }),
    ]);
  } catch (error) {
    console.error(`Could not resize the textures of ${asset.blob.name}:`, error);
    onFailed(asset.blob.name);
    return asset;
  } finally {
    clearTimeout(timer);
  }
}

function resizeFailedMessage(names: string[]) {
  const list = names.join(', ');
  return names.length === 1
    ? `Could not resize the textures of ${list}, so it was imported with its textures as they were.`
    : `Could not resize the textures of ${list}, so they were imported with their textures as they were.`;
}

export interface UseAssetImportOptions {
  /** Called after successful import with the imported asset paths */
  onImportComplete?: (paths: string[]) => void;
  /** Called when import fails */
  onImportError?: (error: Error) => void;
  /** Called when modal is closed without importing */
  onCancel?: () => void;
  /** Whether to allow multiple files (default: true) */
  multiple?: boolean;
  /** Filter function to accept only certain file types */
  acceptExtensions?: string[];
  /** Extra per-file check; a returned error marks the asset invalid so the import is refused */
  validateFile?: (file: File) => Promise<ValidationError>;
}

export interface UseAssetImportReturn {
  /** Whether the import modal is open */
  isModalOpen: boolean;
  /** Whether an import is in progress */
  isImporting: boolean;
  /** The pending assets to be imported (shown in Slider) */
  pendingAssets: Asset[];
  /** Whether the pending assets are valid */
  areAssetsValid: boolean;
  /** Error message if import failed */
  importError: string | null;
  /** The size of the tools a texture resize downloads first, when the host lacks them. */
  textureToolsDownloadMb?: number;
  /** Start the import process with files */
  startImport: (files: File[]) => Promise<void>;
  /** Submit the import (called by Slider) */
  submitImport: (assets: Asset[]) => Promise<void>;
  /** Close the modal and cancel import */
  cancelImport: () => void;
  /** Check if an asset name is available (not already in catalog) */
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
  const { pushNotification } = useSnackbar();
  const catalog = useAppSelector(selectAssetCatalog) ?? { basePath: '', assets: [] };
  const { basePath, assets } = catalog;

  const [pendingAssets, setPendingAssets] = useState<Asset[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [textureToolsDownloadMb, setTextureToolsDownloadMb] = useState<number>();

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

      const checkedAssets = await processAssets(filesToProcess);
      // Asking the host can take seconds, so it is asked only when a texture needs resizing.
      const needsResize = checkedAssets.some(
        asset => isModelAsset(asset) && !!asset.textureIssues?.length,
      );
      const textureTools = needsResize ? await getTextureTools() : undefined;
      // Without a host that resizes textures, none is announced and none is attempted.
      const processedAssets = textureTools
        ? checkedAssets
        : checkedAssets.map(asset =>
            isModelAsset(asset) ? { ...asset, textureIssues: [] } : asset,
          );
      setTextureToolsDownloadMb(
        textureTools && !textureTools.installed ? textureTools.downloadSizeMb : undefined,
      );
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
        const notResized: string[] = [];
        // The first resize also waits for the download of the tools, when the host lacks them.
        let downloadTime = textureToolsDownloadMb ? TOOLS_DOWNLOAD_TIMEOUT_MS : 0;

        for (const pending of assetsToImport) {
          const resizes = isModelAsset(pending) && !!pending.textureIssues?.length;
          const asset = await withFittingTextures(pending, RESIZE_TIMEOUT_MS + downloadTime, name =>
            notResized.push(name),
          );
          if (resizes) downloadTime = 0;
          const content = await convertAssetToBinary(asset);
          const assetPackageName = buildAssetPath(asset);
          const assetPath = `${importBasePath}/${assetPackageName}/${formatFileName(asset)}`;

          if (isModelAsset(asset)) dispatch(modelImportStarted(assetPath));
          dispatch(
            importAsset({
              content,
              basePath: importBasePath,
              assetPackageName,
              reload: true,
              model: isModelAsset(asset)
                ? { path: assetPath, drawThumbnail: !asset.thumbnail }
                : undefined,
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
        if (notResized.length) void pushNotification('warning', resizeFailedMessage(notResized));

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
    [dispatch, catalog, onImportComplete, onImportError, pushNotification, textureToolsDownloadMb],
  );

  const cancelImport = useCallback(() => {
    // Esc and a click outside also land here; the files being written are not stopped by that.
    if (isImporting) return;
    setPendingAssets([]);
    setIsModalOpen(false);
    setImportError(null);
    onCancel?.();
  }, [isImporting, onCancel]);

  return {
    isModalOpen,
    isImporting,
    pendingAssets,
    areAssetsValid,
    importError,
    textureToolsDownloadMb,
    startImport,
    submitImport,
    cancelImport,
    isNameAvailable,
  };
}
