import React from 'react';

import { Button } from '../Button';
import { Modal } from '../Modal';

type Props = {
  name: string;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

/** Asks what to do with the edits of a blueprint that are not saved. */
export function UnsavedChangesModal({ name, onSave, onDiscard, onCancel }: Props) {
  return (
    <Modal
      isOpen
      onRequestClose={onCancel}
      className="Modal--glow"
      contentLabel={`Save changes to ${name}?`}
    >
      <div className="ModalBody ModalBody--message">
        <h2 className="ModalTitle">Save changes to {name}?</h2>
        <p className="ModalText">Saving updates every copy in your scene.</p>
        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="secondary"
            size="lg"
            onClick={onDiscard}
          >
            Don’t save
          </Button>
          <Button
            variant="primary"
            size="lg"
            autoFocus
            onClick={onSave}
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}
