import { useCallback, useMemo, useState } from 'react';
import { CloseIcon } from '/@/atoms/icons-material';
import Button from '/@/atoms/Button';
import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';

import { t } from '/@/modules/store/translation/utils';
import { useDeploy } from '/@/hooks/useDeploy';
import { useWorkspace } from '/@/hooks/useWorkspace';

import { PublishProject } from '/@/components/Modals/PublishProject';

import { SnackbarAlert } from '../Alert';

type Props = { path: string; onClose: () => void; onHold?: () => void };

export function Deploy({ path, onClose, onHold }: Props) {
  const { getDeployment } = useDeploy();
  const deployment = getDeployment(path);

  const sceneTitle = useMemo(() => {
    if (!deployment) return '';
    return deployment.info.title;
  }, [deployment]);

  const props = { path, title: sceneTitle, onClose, onHold };

  if (deployment?.status === 'pending') return <Pending {...props} />;
  if (deployment?.status === 'complete') return <Success {...props} />;
  if (deployment?.status === 'failed') return <Error {...props} />;

  return null;
}

function Pending({ path, title, onClose }: { path: string; title: string; onClose: () => void }) {
  const { projects } = useWorkspace();
  const project = projects.find(p => p.path === path);
  const [open, setOpen] = useState(false);

  const openModal = useCallback(() => {
    setOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    setOpen(false);
  }, []);

  const renderActions = useCallback(
    () => (
      <>
        <Button
          variant="text"
          onClick={openModal}
        >
          {t('snackbar.deploy.pending.actions.view')}
        </Button>
        <IconButton
          aria-label={t('modal.close')}
          onClick={onClose}
        >
          <CloseIcon tone="secondary" />
        </IconButton>
      </>
    ),
    [onClose],
  );

  if (!project) return null;

  return (
    <>
      {!open && (
        <SnackbarAlert
          icon={
            <Spinner
              ring="wide"
              role="progressbar"
              size={20}
              color="primary"
            />
          }
          action={renderActions()}
        >
          {t('snackbar.deploy.pending.title', { title })}
        </SnackbarAlert>
      )}
      <PublishProject
        open={open}
        disableGoBack
        project={project}
        initialStep="deploy"
        onClose={closeModal}
      />
    </>
  );
}

function Success({
  path,
  title,
  onClose,
  onHold,
}: {
  path: string;
  title: string;
  onClose: () => void;
  onHold?: () => void;
}) {
  const { projects } = useWorkspace();
  const project = projects.find(p => p.path === path);
  const [open, setOpen] = useState(false);

  // The dialog lives in this notice: the notice timing out would close it under the creator.
  const openModal = useCallback(() => {
    onHold?.();
    setOpen(true);
  }, [onHold]);

  const renderActions = useCallback(
    () => (
      <>
        <Button
          variant="text"
          onClick={openModal}
        >
          {t('snackbar.deploy.success.actions.view')}
        </Button>
        <IconButton
          aria-label={t('modal.close')}
          onClick={onClose}
        >
          <CloseIcon tone="secondary" />
        </IconButton>
      </>
    ),
    [onClose],
  );

  if (!project) return null;

  return (
    <>
      {!open && (
        <SnackbarAlert
          severity="success"
          action={renderActions()}
        >
          {t('snackbar.deploy.success.title', { title })}
        </SnackbarAlert>
      )}
      <PublishProject
        open={open}
        disableGoBack
        project={project}
        initialStep="deploy"
        onClose={onClose}
      />
    </>
  );
}

function Error({ path, title, onClose }: { path: string; title: string; onClose: () => void }) {
  const { projects } = useWorkspace();
  const project = projects.find(p => p.path === path);
  const [open, setOpen] = useState(false);

  const openModal = useCallback(() => {
    setOpen(true);
  }, []);

  const renderActions = useCallback(
    () => (
      <>
        <Button
          variant="text"
          onClick={openModal}
        >
          {t('snackbar.deploy.error.actions.retry')}
        </Button>
        <IconButton
          aria-label={t('modal.close')}
          onClick={onClose}
        >
          <CloseIcon tone="secondary" />
        </IconButton>
      </>
    ),
    [onClose],
  );

  if (!project) return null;

  return (
    <>
      {!open && (
        <SnackbarAlert
          severity="error"
          action={renderActions()}
        >
          {t('snackbar.deploy.error.title', { title: `"${title}"` })}
        </SnackbarAlert>
      )}
      <PublishProject
        open={open}
        disableGoBack
        project={project}
        // initialStep="deploy"
        onClose={onClose}
      />
    </>
  );
}
