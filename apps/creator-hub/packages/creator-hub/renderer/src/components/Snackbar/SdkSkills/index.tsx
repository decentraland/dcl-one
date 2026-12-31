import { useCallback } from 'react';

import type { Project } from '/shared/types/projects';
import { t } from '/@/modules/store/translation/utils';
import { useWorkspace } from '/@/hooks/useWorkspace';

import { SnackbarAction, SnackbarAlert } from '../Alert';
import { trackUpdateNotice } from '../update-notice';

export function SdkSkills({
  project,
  installed,
  onClose,
}: {
  project: Project;
  installed: boolean;
  onClose: () => void;
}) {
  const { updateSdkSkills } = useWorkspace();
  const notice = installed ? 'skills' : 'missing_skills';

  const handleClickAction = useCallback(() => {
    trackUpdateNotice(notice, 'update', project.id);
    updateSdkSkills(project);
    onClose();
  }, [notice, project, updateSdkSkills, onClose]);

  const handleDismiss = useCallback(() => {
    trackUpdateNotice(notice, 'dismiss', project.id);
    onClose();
  }, [notice, project.id, onClose]);

  return (
    <SnackbarAlert
      severity="info"
      action={
        <SnackbarAction onClick={handleClickAction}>
          {installed
            ? t('snackbar.sdk_skills.outdated.action')
            : t('snackbar.sdk_skills.missing.action')}
        </SnackbarAction>
      }
      onClose={handleDismiss}
    >
      {installed ? t('snackbar.sdk_skills.outdated.title') : t('snackbar.sdk_skills.missing.title')}
    </SnackbarAlert>
  );
}
