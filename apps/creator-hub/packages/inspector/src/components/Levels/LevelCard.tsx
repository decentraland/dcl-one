import React from 'react';

import { t } from '../../lib/i18n';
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
      title={
        tabs
          ? t('Drag “{name}” into the scene, or double-click to open it', { name })
          : t('Drag “{name}” into the scene', { name })
      }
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
          aria-label={t('Open the {name} level', { name })}
          onClick={() => tabs.open(id)}
        >
          {t('Open')}
        </SmallButton>
      )}
    </CardShell>
  );
}
