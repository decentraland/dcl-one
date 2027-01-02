import { useCallback } from 'react';

import { useWorkspace } from '/@/hooks/useWorkspace';
import { t } from '/@/modules/store/translation/utils';
import { ellipsisAtMiddle } from '/@/modules/project';

import { Modal } from '..';

import { DialogButton } from '../../DialogButton';
import { Row } from '../../Row';
import type { Props } from './types';

import './styles.css';

export function MissingProjects({ open, onClose }: Props) {
  const { reimportProject, unlistProjects, missing } = useWorkspace();

  const handleFind = useCallback(
    (path: string) => () => {
      reimportProject(path);
    },
    [],
  );

  const handleDiscard = useCallback(
    (path: string) => () => {
      unlistProjects([path]);
    },
    [],
  );

  const handleDiscardAll = useCallback(() => {
    unlistProjects(missing);
    onClose();
  }, []);

  return (
    <Modal
      open={open}
      title={`${t('modal.missing_projects.title')} (${missing.length})`}
      onClose={onClose}
      size="tiny"
      actions={
        <DialogButton
          type="button"
          tone="secondary"
          onClick={handleDiscardAll}
          disabled={missing.length === 0}
        >
          {t('modal.missing_projects.discard_all')}
        </DialogButton>
      }
    >
      <div className="MissingProjects">
        {missing.map(path => (
          <Row key={path}>
            {ellipsisAtMiddle(path, 40)}
            <div className="actions">
              <DialogButton
                type="button"
                tone="primary"
                size="sm"
                onClick={handleFind(path)}
              >
                {t('modal.missing_projects.find')}
              </DialogButton>
              <DialogButton
                type="button"
                tone="outline"
                size="sm"
                onClick={handleDiscard(path)}
              >
                {t('modal.missing_projects.discard')}
              </DialogButton>
            </div>
          </Row>
        ))}
      </div>
    </Modal>
  );
}
