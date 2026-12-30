import React from 'react';

import { t } from '../../lib/i18n';
import type { MyLevelsState } from '../../lib/sdk/levels';
import { CardShell } from './CardShell';
import { getMyCard, useMyLevels } from './context';
import { countParts } from './labels';
import { LevelPicture } from './LevelPicture';
import { openBrokenLevelMenu, openFailedItemMenu, openMyLevelMenu } from './MyLevelMenu';

import styles from './Panel.module.css';

type Level = MyLevelsState['levels'] extends ReadonlyMap<string, infer T> ? T : never;

/** A level that all scenes can get. */
export function MyLevelCard({ level }: { level: Level }) {
  const mine = useMyLevels();
  if (!mine) return null;
  const { id, name, parts } = level;
  const isSame = mine.isSame.get(id);
  return (
    <CardShell
      card={getMyCard(id)}
      id={id}
      isShared
      name={name}
      usage={
        isSame === undefined ? countParts(parts) : isSame ? t('In this scene') : t('Changed here')
      }
      title={t('Drag “{name}” into the scene', { name })}
      warning={mine.notes.get(id)}
      picture={
        <LevelPicture
          src={mine.pictures.get(id)}
          className={styles.picture}
        />
      }
      onOpen={() => void mine.place(id)}
      onMenu={event => openMyLevelMenu(event, id)}
      onRename={value => void mine.rename(id, value)}
    />
  );
}

type BadCardProps = {
  id: string;
  name: string;
  reason: string;
  onMenu: (event: React.MouseEvent, id: string) => void;
};

function BadCard({ id, name, reason, onMenu }: BadCardProps) {
  const mine = useMyLevels();
  return (
    <CardShell
      card={getMyCard(id)}
      id={id}
      isShared
      name={name}
      usage={t('Can’t be used')}
      title={reason}
      warning={reason}
      isBad
      picture={
        <LevelPicture
          src={mine?.pictures.get(id)}
          className={styles.picture}
        />
      }
      onMenu={event => onMenu(event, id)}
    />
  );
}

/** A custom item that can't become a level. */
export const FailedItemCard = ({ item }: { item: MyLevelsState['failed'][number] }) => (
  <BadCard
    {...item}
    onMenu={openFailedItemMenu}
  />
);

/** A level whose folder can't be used. */
export const BrokenLevelCard = ({ level }: { level: MyLevelsState['broken'][number] }) => (
  <BadCard
    id={level.key}
    name={level.name}
    reason={level.reason}
    onMenu={openBrokenLevelMenu}
  />
);
