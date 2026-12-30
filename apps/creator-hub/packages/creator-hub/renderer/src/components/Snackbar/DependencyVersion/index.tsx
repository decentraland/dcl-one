import { useCallback } from 'react';

import type { Project } from '/shared/types/projects';

import { t } from '/@/modules/store/translation/utils';
import { describeSdkUpdate } from '/@/modules/store/workspace/utils';
import { useEditor } from '/@/hooks/useEditor';
import { useWorkspace } from '/@/hooks/useWorkspace';

import { SnackbarAction, SnackbarAlert } from '../Alert';
import { trackUpdateNotice } from '../update-notice';

type Props = {
  /** The scene the notice is about. */
  project: Project;
  onClose: () => void;
};

export function NewDependencyVersion({ project, onClose }: Props) {
  const { project: openProject, isInstallingProject } = useEditor();
  const { updatePackages } = useWorkspace();

  const handleClickUpdate = useCallback(() => {
    if (isInstallingProject) return;
    if (openProject) {
      trackUpdateNotice('dependencies', 'update', openProject.id);
      updatePackages(openProject);
    }
    onClose();
  }, [openProject, isInstallingProject]);

  const handleDismiss = useCallback(() => {
    trackUpdateNotice('dependencies', 'dismiss', project.id);
    onClose();
  }, [project.id, onClose]);

  return (
    <SnackbarAlert
      severity="info"
      note={describeSdkUpdate(project.dependencyAvailableUpdates)}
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
