import React from 'react';

import { CardShell } from './CardShell';
import { useLevels } from './context';
import { openLevelMenu } from './LevelMenu';
import { LevelPicture } from './LevelPicture';
import { SmallButton } from './SmallButton';

import styles from './Panel.module.css';

type Props = {
  id: string;
  name: string;
  /** How many copies there are, as it is written under the name. */
  usage: string;
};

/** A level of the scene. */
export function LevelCard({ id, name, usage }: Props) {
  const levels = useLevels();
  if (!levels) return null;
  const { tabs, actions } = levels;
  return (
    <CardShell
      card={id}
      id={id}
      name={name}
      usage={usage}
      title={`Drag “${name}” into the scene${tabs ? ', or double-click to open it' : ''}`}
      picture={
        <LevelPicture
          id={id}
          className={styles.picture}
        />
      }
      onOpen={tabs ? () => tabs.open(id) : undefined}
      onMenu={event => openLevelMenu(event, id)}
      onRename={value => void actions.rename(id, value)}
    >
      {tabs && (
        <SmallButton
          className={styles.open}
          aria-label={`Open the ${name} level`}
          onClick={() => tabs.open(id)}
        >
          Open
        </SmallButton>
      )}
    </CardShell>
  );
}
