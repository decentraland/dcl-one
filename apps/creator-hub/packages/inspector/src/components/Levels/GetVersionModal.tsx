import React from 'react';

import { countCopies } from '../../lib/sdk/levels';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { countCopiesLabel } from './labels';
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

const TITLE = 'Use the version from My levels?';

/** Asks before a level of the scene gets the contents of the one in My levels. */
export function GetVersionModal(props: Props) {
  const { id, name, sceneName, picture, others, onGet, onCancel } = props;
  const count = countCopies(useSceneOverview(), id);
  const copies =
    count === 0
      ? ''
      : count === 1
        ? ', and so does its copy'
        : `, and so do its ${countCopiesLabel(count)}`;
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
            {name} in {sceneName} changes to this one{copies}. What you changed on a single copy
            stays.
            {others.length > 0 &&
              ` It has ${others.join(', ')} inside, which gets the version from My levels too.`}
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
            onClick={onGet}
          >
            Use it
          </Button>
        </div>
      </div>
    </Modal>
  );
}
