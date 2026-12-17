import { useCallback } from 'react';

import { getActiveSceneClient } from '/@/modules/rpc/active-scene';
import { t } from '/@/modules/store/translation/utils';

import { SnackbarAction, SnackbarAlert } from '../Alert';

export function OutdatedSmartItems({ count, onClose }: { count: number; onClose: () => void }) {
  const handleClickUpdate = useCallback(() => {
    getActiveSceneClient()
      ?.updateSmartItems()
      .catch(error => console.error('Failed to ask the editor to update the smart items', error));
    onClose();
  }, [onClose]);

  return (
    <SnackbarAlert
      severity="info"
      action={
        <SnackbarAction onClick={handleClickUpdate}>
          {t('snackbar.outdated_smart_items.actions.update')}
        </SnackbarAction>
      }
      onClose={onClose}
    >
      {t('snackbar.outdated_smart_items.title', { count })}
    </SnackbarAlert>
  );
}
