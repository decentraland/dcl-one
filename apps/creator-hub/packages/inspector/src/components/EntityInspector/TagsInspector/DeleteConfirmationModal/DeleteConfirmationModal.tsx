import React from 'react';

import { t } from '../../../../lib/i18n';
import { Modal } from '../../../Modal';
import { Button } from '../../../Button';
import { withSdk } from '../../../../hoc/withSdk';
import './styles.css';

import type { DeleteConfirmationModalProps } from './types';

export const DeleteConfirmationModal = withSdk<DeleteConfirmationModalProps>(
  ({ tag, open, onClose, onConfirm, sdk }) => {
    const entitiesCount = Array.from(sdk.engine.getEntitiesByTag(tag)).length;

    return (
      <Modal
        isOpen={open}
        onRequestClose={onClose}
        className="DeleteConfirmationModal"
        overlayClassName="DeleteConfirmationModalOverlay"
      >
        <div className="content">
          <h2 className="title">{t('Delete tag')}</h2>
          <div className="description">
            {t(
              'Deleting "{tag}" will remove it from the tag list and from every associated entity within this scene.',
              { tag },
            )}
          </div>
          {entitiesCount > 0 && (
            <div className="warning">
              {t(
                'This tag is currently used by {count, plural, one {# entity} other {# entities}}',
                { count: entitiesCount },
              )}
            </div>
          )}
        </div>
        <div className="actions">
          <Button
            variant="primary"
            size="lg"
            onClick={onConfirm}
          >
            {t('Remove')}
          </Button>
          <Button
            variant="secondary"
            size="lg"
            onClick={onClose}
          >
            {t('Cancel')}
          </Button>
        </div>
      </Modal>
    );
  },
);
