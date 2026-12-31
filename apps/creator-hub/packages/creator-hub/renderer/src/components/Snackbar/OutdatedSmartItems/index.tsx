import { useCallback } from 'react';

import { useEditor } from '/@/hooks/useEditor';
import { getActiveSceneClient } from '/@/modules/rpc/active-scene';
import { t } from '/@/modules/store/translation/utils';

import { SnackbarAction, SnackbarAlert } from '../Alert';
import { trackUpdateNotice } from '../update-notice';

export function OutdatedSmartItems({ count, onClose }: { count: number; onClose: () => void }) {
  const { project } = useEditor();

  const handleClickUpdate = useCallback(() => {
    trackUpdateNotice('smart_items', 'update', project?.id);
    getActiveSceneClient()
      ?.updateSmartItems()
      .catch(error => console.error('Failed to ask the editor to update the smart items', error));
    onClose();
  }, [project?.id, onClose]);

  const handleDismiss = useCallback(() => {
    trackUpdateNotice('smart_items', 'dismiss', project?.id);
    onClose();
  }, [project?.id, onClose]);

  return (
    <SnackbarAlert
      severity="info"
      action={
        <SnackbarAction onClick={handleClickUpdate}>
          {t('snackbar.outdated_smart_items.actions.update')}
        </SnackbarAction>
      }
      onClose={handleDismiss}
    >
      {t('snackbar.outdated_smart_items.title', { count })}
    </SnackbarAlert>
  );
}
