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
  /** What the scene calls it. */
  name: string;
  sceneName: string;
  picture?: string;
  /** The levels inside it that the scene has too, which change as well. */
  others: readonly string[];
  onGet: () => void;
  onCancel: () => void;
};

const TITLE = t('Use the version from My levels?');

/** Asks before a level of the scene gets the contents of the one in My levels. */
export function GetVersionModal(props: Props) {
  const { id, name, sceneName, picture, others, onGet, onCancel } = props;
  const count = countCopies(useSceneOverview(), id);
  const change = t(
    '{count, plural, =0 {{name} in {scene} changes to this one.} one {{name} in {scene} changes to this one, and so does its copy.} other {{name} in {scene} changes to this one, and so do its # copies.}} What you changed on a single copy stays.',
    { count, name, scene: sceneName },
  );
  const inside = t('It has {names} inside, which gets the version from My levels too.', {
    names: others.join(', '),
  });
  return (
    <Modal
      isOpen
      onRequestClose={onCancel}
      className={`Modal--glow ${styles.dialog}`}
      contentLabel={TITLE}
    >
      <div className={`ModalBody ${styles.body}`}>
        <h2 className="ModalTitle">{TITLE}</h2>
        <div className={styles.about}>
          <LevelPicture
            src={picture}
            className={styles.picture}
          />
          <p className={styles.text}>
            {change}
            {others.length > 0 && ` ${inside}`}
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
            onClick={onGet}
          >
            {t('Use it')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
