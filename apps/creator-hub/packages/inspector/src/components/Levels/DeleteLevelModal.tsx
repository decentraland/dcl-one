import React from 'react';

import { t } from '../../lib/i18n';
import { countCopies } from '../../lib/sdk/levels';
import { Button } from '../Button';
import { Modal } from '../Modal';

import { LevelPicture } from './LevelPicture';
import { useSceneOverview } from './useOverview';

import styles from './Dialogs.module.css';

type Props = {
  id: string;
  name: string;
  onDelete: () => void;
  onCancel: () => void;
};

/** Asks before a level is deleted, and says what happens to its copies. */
export function DeleteLevelModal({ id, name, onDelete, onCancel }: Props) {
  const count = countCopies(useSceneOverview(), id);
  const title = t('Delete {name}?', { name });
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
              ? t('It has no copies in the scene.')
              : count === 1
                ? t('Its copy stays in the scene as ordinary entities.')
                : t(
                    'Its {count, plural, one {# copy stays} other {# copies stay}} in the scene as ordinary entities. They stop following each other.',
                    { count },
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
            variant="primary"
            size="lg"
            autoFocus
            onClick={onDelete}
          >
            {t('Delete')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
