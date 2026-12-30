import React, { useState, useCallback, useMemo } from 'react';
import { FiAlertTriangle, FiCheckCircle } from 'react-icons/fi';
import Spinner from '@atoms/Spinner';
import { t } from '../../lib/i18n';
import { cx } from '../../lib/utils/cx';
import { useSnackbar } from '../../hooks/useSnackbar';
import { getStorage } from '../../lib/data-layer/client/storage';
import { removeAssetFiles, removeEmptiedFolders } from '../../lib/data-layer/remove-assets';
import { DEFAULT_UNDO_MAX_SIZE } from '../../lib/data-layer/host/utils/undo-redo-array';
import { setRemovedFiles } from '../../redux/clean-assets';
import { getAssetCatalog, getDataLayerInterface } from '../../redux/data-layer';
import { useAppDispatch } from '../../redux/hooks';
import { ConfirmModal, Modal, ModalTitleBar } from '../Modal';
import { Button } from '../Button';
import CleanupIcon from '../Icons/Cleanup';
import { Alert, CheckboxField } from '../ui';
import { MIXED_VALUE } from '../ui/utils';
import { normalizeBytes } from '../ImportAsset/utils';
import type { Props } from './types';

import './CleanAssets.css';

/** The side note about files used by code, for the current selection and scan. */
export function getCodeNote(usedFileSelected: boolean, codeScanned: boolean): string {
  const selection = usedFileSelected
    ? t('At least one of the files you marked for deletion is used by your scene or its code.')
    : codeScanned
      ? t('Files that your code names are kept.')
      : '';
  const limits = codeScanned
    ? t(
        'A file whose name the code builds while running (like "monster" + i + ".glb") or gets from a server still shows as unused, so check the list before removing.',
      )
    : t(
        'No scene code was read, so a file that only code uses may show as unused. Check the list before removing.',
      );
  return [selection, limits].filter(Boolean).join(' ');
}

/** The path with a line-break opportunity after each slash, so a long path wraps between folders. */
export function withPathBreaks(path: string): React.ReactNode[] {
  return path
    .split('/')
    .flatMap((part, index, parts) =>
      index < parts.length - 1 ? [part, '/', <wbr key={index} />] : [part],
    );
}

const CleanAssets: React.FC<Props> = ({
  isOpen,
  onClose,
  onScan,
  assets,
  codeScanned,
  isScanning,
  scanFailed = false,
  selectedAssets,
  onSelect,
  onSelectAll,
}) => {
  const dispatch = useAppDispatch();
  const [isRemoving, setIsRemoving] = useState(false);
  const [showConfirmation, setShowConfirmation] = useState(false);
  const { pushNotification } = useSnackbar();

  const unusedAssets = useMemo(() => assets.filter(a => a.unused).map(a => a.path), [assets]);
  const totalSize = useMemo(() => assets.reduce((sum, a) => sum + a.size, 0), [assets]);
  const selectedSize = useMemo(
    () => assets.reduce((sum, a) => (selectedAssets.has(a.path) ? sum + a.size : sum), 0),
    [assets, selectedAssets],
  );
  const usedFileSelected = useMemo(
    () => assets.some(asset => !asset.unused && selectedAssets.has(asset.path)),
    [assets, selectedAssets],
  );
  const reducedSize = useMemo(() => totalSize - selectedSize, [totalSize, selectedSize]);
  const allSelected = useMemo(
    () => assets.length > 0 && selectedAssets.size === assets.length,
    [assets.length, selectedAssets.size],
  );
  const onlyUnusedSelected = useMemo(
    () =>
      unusedAssets.length > 0 &&
      selectedAssets.size === unusedAssets.length &&
      unusedAssets.every(path => selectedAssets.has(path)),
    [unusedAssets, selectedAssets],
  );
  const isIndeterminate = useMemo(
    () => (selectedAssets.size > 0 && selectedAssets.size < assets.length) || onlyUnusedSelected,
    [assets.length, selectedAssets.size, onlyUnusedSelected],
  );

  const handleSelectAll = useCallback(() => {
    if (selectedAssets.size === 0) {
      // None selected → Select all
      onSelectAll(true);
    } else if (allSelected) {
      // All selected → Select only unused
      onSelectAll(false);
      unusedAssets.forEach(path => onSelect(path));
    } else if (onlyUnusedSelected) {
      // Only unused selected → Deselect all
      onSelectAll(false);
    } else {
      // Some other mix → Select all
      onSelectAll(true);
    }
  }, [selectedAssets.size, allSelected, onlyUnusedSelected, unusedAssets, onSelect, onSelectAll]);

  const handleRemoveSelected = useCallback(async () => {
    if (selectedAssets.size === 0) return;

    const dataLayer = getDataLayerInterface();
    if (!dataLayer) return;

    setIsRemoving(true);

    try {
      const filePaths = Array.from(selectedAssets.values());
      const filesBackup = await dataLayer.getFilesList({ paths: filePaths });
      const { removed, error, batched } = await removeAssetFiles(dataLayer, filePaths);
      const storage = getStorage();
      if (storage) await removeEmptiedFolders(storage, removed);
      const backups = filesBackup.files
        .filter(file => file.success && file.content && removed.includes(file.path))
        .map(file => ({ path: file.path, content: file.content }));
      if (removed.length) dispatch(setRemovedFiles(backups));

      if (!error) {
        const removedBytes = assets
          .filter(asset => removed.includes(asset.path))
          .reduce((total, asset) => total + asset.size, 0);
        const undoHint =
          batched && removedBytes < DEFAULT_UNDO_MAX_SIZE
            ? ` ${t('Press Ctrl+Z (Cmd+Z) to undo.')}`
            : '';
        pushNotification(
          'success',
          t('{count, plural, one {# file has} other {# files have}} been removed.', {
            count: removed.length,
          }) + undoHint,
        );
        setShowConfirmation(false);
      } else if (removed.length) {
        console.error('Failed to remove some files:', error);
        const failed = filePaths.length - removed.length;
        pushNotification(
          'error',
          t(
            '{removed, plural, one {# file has} other {# files have}} been removed. {failed, plural, one {# file} other {# files}} could not be removed.',
            { removed: removed.length, failed },
          ),
        );
      } else {
        console.error('Failed to remove files:', error);
        pushNotification('error', t('Failed to remove files. Please try again.'));
      }
    } catch (error) {
      console.error('Failed to read the files to remove:', error);
      pushNotification('error', t('Failed to remove files. Please try again.'));
    } finally {
      dispatch(getAssetCatalog());
      onClose();
      setIsRemoving(false);
    }
  }, [assets, selectedAssets, onClose, pushNotification, dispatch]);

  const validateRemove = useCallback(() => {
    if (selectedAssets.size === 0) return;

    // Show remove confirmation modal if any selected asset is in use
    if (usedFileSelected) setShowConfirmation(true);
    else handleRemoveSelected();
  }, [selectedAssets, usedFileSelected, handleRemoveSelected]);

  const isBusy = isScanning || isRemoving;
  const hasFailed = !isBusy && scanFailed;
  const isEmpty = !isBusy && !scanFailed && unusedAssets.length === 0;

  return (
    <Modal
      isOpen={isOpen}
      onRequestClose={onClose}
      className="CleanAssetsModal Modal--glow"
    >
      <ModalTitleBar
        title={t('Remove Unused Assets')}
        onClose={onClose}
      />

      <div className="CleanAssets">
        <div className="LeftPanel">
          <p className="Intro">
            {t(
              'This tool helps you clean up leftover files that are no longer in use by your scene.',
            )}
          </p>
          <Alert
            severity="warning"
            role="note"
          >
            {t(
              'All unused files will be permanently deleted. Please back up your scene before removing any files.',
            )}
          </Alert>
          <Alert
            severity="warning"
            role="note"
          >
            {getCodeNote(usedFileSelected, codeScanned)}
          </Alert>
        </div>

        <div
          className="Divider"
          aria-hidden
        />

        <div className="RightPanel">
          {isBusy ? (
            <div className="Status">
              <Spinner size={34} />
              <p className="StatusTitle">
                {isScanning ? t('Scanning scene assets…') : t('Removing selected assets…')}
              </p>
            </div>
          ) : hasFailed ? (
            <div
              className="Status Failed"
              role="alert"
            >
              <span
                className="EmptyIcon"
                aria-hidden
              >
                <FiAlertTriangle />
              </span>
              <p className="StatusTitle">{t('Scan failed')}</p>
              <p className="StatusText">
                {t(
                  "The scene's files could not be read, so nothing is listed. Scan again to retry.",
                )}
              </p>
            </div>
          ) : isEmpty ? (
            <div className="Status Empty">
              <span
                className="EmptyIcon"
                aria-hidden
              >
                <FiCheckCircle />
              </span>
              <p className="StatusTitle">{t('No unused assets')}</p>
              <p className="StatusText">
                {t('Every file in your scene is in use, so there is nothing to remove.')}
              </p>
            </div>
          ) : (
            <>
              <div className="stats">
                <CheckboxField
                  type="checkbox"
                  aria-label={t('Select all files')}
                  checked={allSelected}
                  value={isIndeterminate ? MIXED_VALUE : undefined}
                  onChange={handleSelectAll}
                  className="checkbox"
                />
                <p className="FilesCounter">{t('{count} files', { count: assets.length })}</p>
                <p className="TotalSize">
                  {t('Total size: {totalSize}', { totalSize: normalizeBytes(totalSize) })}
                </p>
                <p className="ReducedSize">
                  {t('Reduced size: {reducedSize}', { reducedSize: normalizeBytes(reducedSize) })}
                </p>
              </div>

              <div className="FileList">
                {assets.map(asset => (
                  <label
                    key={asset.path}
                    className={cx('FileItem', { selected: selectedAssets.has(asset.path) })}
                  >
                    <CheckboxField
                      type="checkbox"
                      checked={selectedAssets.has(asset.path)}
                      onChange={() => onSelect(asset.path)}
                      className="checkbox"
                    />
                    <span className="path">{withPathBreaks(asset.path)}</span>
                    {asset.unused && (
                      <span
                        className="Unused"
                        aria-hidden
                      >
                        <CleanupIcon />
                      </span>
                    )}
                    {!asset.unused && selectedAssets.has(asset.path) && (
                      <span
                        className="InUse"
                        title={
                          asset.usedByCode
                            ? t('Your code uses this file')
                            : t('Your scene uses this file')
                        }
                      >
                        <FiAlertTriangle />
                      </span>
                    )}
                    <span className="size">{normalizeBytes(asset.size)}</span>
                  </label>
                ))}
              </div>
            </>
          )}

          <div className="footer ModalActions">
            <Button
              variant="secondary"
              size="lg"
              onClick={onScan}
              disabled={isBusy}
              className="ScanButton"
            >
              {t('Scan again')}
            </Button>
            {isEmpty ? (
              <Button
                variant="primary"
                size="lg"
                onClick={onClose}
                className="OkButton"
              >
                {t('OK')}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="lg"
                onClick={validateRemove}
                disabled={isBusy || selectedAssets.size === 0}
                className="RemoveButton"
                startIcon={<CleanupIcon />}
              >
                {t('Remove selected')}
              </Button>
            )}
          </div>
        </div>
      </div>
      <ConfirmModal
        isOpen={showConfirmation}
        title={t('Remove selected?')}
        confirmLabel={t('Remove')}
        cancelLabel={t('Back')}
        onConfirm={handleRemoveSelected}
        onCancel={() => setShowConfirmation(false)}
        overlayClassName="CleanAssetsConfirmOverlay"
      >
        {t(
          'Some selected files might be in use. Removing them from the scene could cause the scene to stop working.',
        )}
      </ConfirmModal>
    </Modal>
  );
};

export default React.memo(CleanAssets);
