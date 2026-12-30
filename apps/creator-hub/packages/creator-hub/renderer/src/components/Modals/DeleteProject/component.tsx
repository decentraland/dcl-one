import { useCallback, useState } from 'react';
import Alert from '/@/atoms/Alert';
import Checkbox from '/@/atoms/Checkbox';

import { t } from '/@/modules/store/translation/utils';

import { DialogButton } from '/@/components/DialogButton';
import { Modal } from '..';

import type { Props } from './types';

import './styles.css';

export function DeleteProject({ open, project, onClose, onSubmit }: Props) {
  const [shouldDeleteFiles, setShouldDeleteFiles] = useState(false);

  const handleSubmit = useCallback(() => {
    onSubmit(project, shouldDeleteFiles);
  }, [shouldDeleteFiles, onSubmit, project]);

  return (
    <Modal
      open={open}
      title={t('modal.delete_project.title', { title: project.title })}
      size="tiny"
      className="DeleteProjectModal"
      actions={
        <>
          <DialogButton
            type="button"
            tone="secondary"
            onClick={onClose}
          >
            {t('modal.cancel')}
          </DialogButton>
          <DialogButton
            type="button"
            tone="primary"
            onClick={handleSubmit}
          >
            {t('modal.confirm')}
          </DialogButton>
        </>
      }
    >
      <Checkbox
        className="delete-files"
        checked={shouldDeleteFiles}
        onChange={setShouldDeleteFiles}
      >
        {t('modal.delete_project.files_checkbox')}
      </Checkbox>

      {shouldDeleteFiles && (
        <Alert
          severity="error"
          className="delete-files-warning"
        >
          {t('modal.delete_project.files_warning')}
        </Alert>
      )}
    </Modal>
  );
}
