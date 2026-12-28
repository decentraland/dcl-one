import React from 'react';

import { countCopies } from '../../lib/sdk/blueprints';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { BlueprintPicture } from './BlueprintPicture';
import { countCopiesLabel } from './labels';
import { useSceneName } from './useSceneName';
import { useSceneOverview } from './useOverview';

import styles from './Dialogs.module.css';

type Props = {
  id: string;
  name: string;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

/** Asks what to do with the edits of a blueprint that are not saved. */
export function UnsavedChangesModal({ id, name, onSave, onDiscard, onCancel }: Props) {
  const count = countCopies(useSceneOverview(), id);
  const sceneName = useSceneName();
  const title = `Save changes to ${name}?`;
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
            {count === 0 ? (
              'It has no copies in the scene yet.'
            ) : (
              <>
                Saving updates its <strong>{countCopiesLabel(count)}</strong> in {sceneName}. What
                you changed on a single copy stays.
              </>
            )}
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
