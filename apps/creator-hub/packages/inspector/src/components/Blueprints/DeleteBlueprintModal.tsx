import React from 'react';

import { countCopies } from '../../lib/sdk/blueprints';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { BlueprintPicture } from './BlueprintPicture';
import { countCopiesLabel } from './labels';
import { useSceneOverview } from './useOverview';

import styles from './Dialogs.module.css';

type Props = {
  id: string;
  name: string;
  onDelete: () => void;
  onCancel: () => void;
};

/** Asks before a blueprint is deleted, and says what happens to its copies. */
export function DeleteBlueprintModal({ id, name, onDelete, onCancel }: Props) {
  const count = countCopies(useSceneOverview(), id);
  const title = `Delete ${name}?`;
  return (
    <Modal
      isOpen
      onRequestClose={onCancel}
      className={`Modal--glow ${styles.dialog}`}
      contentLabel={title}
    >
      <div className={`ModalBody ${styles.body}`}>
        <h2 className="ModalTitle">{title}</h2>
        <div className={styles.about}>
          <BlueprintPicture
            id={id}
            className={styles.picture}
          />
          <p className={styles.text}>
            {count === 0
              ? 'It has no copies in the scene.'
              : count === 1
                ? 'Its copy stays in the scene as ordinary entities.'
                : `Its ${countCopiesLabel(count)} stay in the scene as ordinary entities. They stop following each other.`}
          </p>
        </div>
        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="lg"
            autoFocus
            onClick={onDelete}
          >
            Delete
          </Button>
        </div>
      </div>
    </Modal>
  );
}
