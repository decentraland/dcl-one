import React from 'react';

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
        className="Modal--glow"
        overlayClassName="DeleteConfirmationModalOverlay"
      >
        <div className="ModalBody ModalBody--message">
          <h2 className="ModalTitle">Delete tag</h2>
          <p className="ModalText">
            Deleting "{tag}" will remove it from the tag list and from every associated entity
            within this scene.
          </p>
          {entitiesCount > 0 && (
            <p className="ModalText ModalText--warning">
              This tag is currently used by {entitiesCount}{' '}
              {entitiesCount === 1 ? 'entity' : 'entities'}
            </p>
          )}
          <div className="ModalActions">
            <Button
              variant="secondary"
              size="lg"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="lg"
              onClick={onConfirm}
            >
              Remove
            </Button>
          </div>
        </div>
      </Modal>
    );
  },
);
