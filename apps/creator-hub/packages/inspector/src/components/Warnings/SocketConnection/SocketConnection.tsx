import React, { useEffect } from 'react';

import { t } from '../../../lib/i18n';
import { Warning } from '../Warning';
import { useAppDispatch, useAppSelector } from '../../../redux/hooks';
import {
  ErrorType,
  clearError,
  isConnectionError,
  selectDataLayerError,
  selectDataLayerErrorCount,
} from '../../../redux/data-layer';

const mapError = {
  [ErrorType.Disconnected]: t('Socket disconnected. Please refresh the page'),
  [ErrorType.Reconnecting]: t('Disconnected. Trying to reconnect...'),
  [ErrorType.Save]: t('Failed to save. Please try again.'),
  [ErrorType.GetPreferences]: t('Failed to get inspector settings.'),
  [ErrorType.SetPreferences]: t('Failed to save inspector settings.'),
  [ErrorType.GetAssetCatalog]: t('Failed to get assets.'),
  [ErrorType.Undo]: t('Undo failed.'),
  [ErrorType.Redo]: t('Redo failed.'),
  [ErrorType.ImportAsset]: t('Failed to import new asset.'),
  [ErrorType.RemoveAsset]: t('Failed to remove asset.'),
  [ErrorType.PartialRemoveAsset]: t('Some assets could not be removed.'),
  [ErrorType.SaveThumbnail]: t('Failed to save thumbnail.'),
  [ErrorType.GetThumbnails]: t('Failed to get thumbnails.'),
  [ErrorType.CreateCustomAsset]: t('Failed to create custom item.'),
  [ErrorType.DeleteCustomAsset]: t('Failed to delete custom item.'),
  [ErrorType.RenameCustomAsset]: t('Failed to rename custom item.'),
};

export const OPERATION_ERROR_VISIBLE_MS = 6000;

const SocketConnection: React.FC = () => {
  const dispatch = useAppDispatch();
  const error = useAppSelector(selectDataLayerError);
  const errorCount = useAppSelector(selectDataLayerErrorCount);

  useEffect(() => {
    if (!error || isConnectionError(error)) return;
    const timeout = setTimeout(() => dispatch(clearError({ error })), OPERATION_ERROR_VISIBLE_MS);
    return () => clearTimeout(timeout);
  }, [error, errorCount, dispatch]);

  if (!error) return null;
  return (
    <Warning
      severity={error === ErrorType.Reconnecting ? 'warning' : 'error'}
      title={mapError[error]}
    />
  );
};

export default React.memo(SocketConnection);
