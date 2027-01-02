import React from 'react';

import { t } from '../../lib/i18n';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { LevelPicture } from './LevelPicture';

import styles from './Dialogs.module.css';

type Props = {
  name: string;
  picture?: string;
  onDelete: () => void;
  onCancel: () => void;
};

/** Asks before a level is deleted from My levels. */
export function DeleteMyLevelModal({ name, picture, onDelete, onCancel }: Props) {
  const title = t('Delete {name} from My levels?', { name });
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
            src={picture}
            className={styles.picture}
          />
          <p className={styles.text}>{t('Scenes that already have it keep it.')}</p>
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
