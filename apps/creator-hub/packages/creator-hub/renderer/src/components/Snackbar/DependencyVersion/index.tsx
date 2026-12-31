import { useCallback } from 'react';

import type { DependencyState } from '/shared/types/projects';

import { t } from '/@/modules/store/translation/utils';
import { describeSdkUpdate } from '/@/modules/store/workspace/utils';
import { useEditor } from '/@/hooks/useEditor';
import { useWorkspace } from '/@/hooks/useWorkspace';

import { SnackbarAction, SnackbarAlert } from '../Alert';
import { trackUpdateNotice } from '../update-notice';

type Props = {
  updates: DependencyState;
  onClose: () => void;
};

export function NewDependencyVersion({ updates, onClose }: Props) {
  const { project, isInstallingProject } = useEditor();
  const { updatePackages } = useWorkspace();

  const handleClickUpdate = useCallback(() => {
    if (isInstallingProject) return;
    trackUpdateNotice('dependencies', 'update', project?.id);
    if (project) {
      updatePackages(project);
    }
    onClose();
  }, [project, isInstallingProject]);

  const handleDismiss = useCallback(() => {
    trackUpdateNotice('dependencies', 'dismiss', project?.id);
    onClose();
  }, [project?.id, onClose]);

  return (
    <SnackbarAlert
      severity="info"
      note={describeSdkUpdate(updates)}
      action={
        <SnackbarAction
          onClick={handleClickUpdate}
          disabled={isInstallingProject}
        >
          {t('snackbar.new_dependency_version.actions.update')}
        </SnackbarAction>
      }
      onClose={handleDismiss}
    >
      {t('snackbar.new_dependency_version.title')}
    </SnackbarAlert>
  );
}
