import React from 'react';

import { t, tRich } from '../../lib/i18n';
import { countCopies } from '../../lib/sdk/levels';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { LevelPicture } from './LevelPicture';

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

/** Asks what to do with the edits of a level that are not saved. */
export function UnsavedChangesModal({ id, name, onSave, onDiscard, onCancel }: Props) {
  const count = countCopies(useSceneOverview(), id);
  const sceneName = useSceneName();
  const title = t('Save changes to {name}?', { name });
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
          <LevelPicture
            id={id}
            className={styles.picture}
          />
          <p className={styles.text}>
            {count === 0
              ? t('It has no copies in the scene yet.')
              : tRich(
                  'Saving updates its <strong>{count, plural, one {# copy} other {# copies}}</strong> in {sceneName}. What you changed on a single copy stays.',
                  { count, sceneName, strong: text => <strong>{text}</strong> },
                )}
          </p>
        </div>
        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={onCancel}
          >
            {t('Cancel')}
          </Button>
          <Button
            variant="secondary"
            size="lg"
            onClick={onDiscard}
          >
            {t('Don’t save')}
          </Button>
          <Button
            variant="primary"
            size="lg"
            autoFocus
            onClick={onSave}
          >
            {t('Save')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
