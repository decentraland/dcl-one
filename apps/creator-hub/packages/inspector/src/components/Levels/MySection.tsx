import React from 'react';
import { useDrop } from 'react-dnd';

import { t } from '../../lib/i18n';
import type { LevelDrop } from '../../lib/sdk/drag-drop';
import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { useLevels, useMyLevels } from './context';
import { BrokenLevelCard, FailedItemCard, MyLevelCard } from './MyLevelCard';
import { Section } from './Section';
import { SmallButton } from './SmallButton';

import styles from './Panel.module.css';

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/** The levels that all scenes share. A card of the scene that is dropped here is saved to them. */
export function MySection({ term }: { term: string }) {
  const levels = useLevels();
  const mine = useMyLevels();
  const [{ isOver }, drop] = useDrop(
    () => ({
      accept: DropTypesEnum.Level,
      canDrop: ({ context }: LevelDrop) => !context.isShared,
      drop: ({ value }: LevelDrop) => void mine?.drop(value),
      collect: monitor => ({ isOver: monitor.isOver() && monitor.canDrop() }),
    }),
    [mine],
  );
  if (!levels || !mine?.isLoaded) return null;
  const isMatch = ({ name }: { name: string }) => name.toLowerCase().includes(term);
  const all = [...mine.levels.values()].filter(isMatch).sort(byName);
  const failed = mine.failed.filter(isMatch).sort(byName);
  const broken = mine.broken.filter(isMatch).sort(byName);
  const count = all.length + failed.length + broken.length;
  return (
    <Section
      title={t('My levels')}
      count={count}
      hint={t('In all your scenes')}
      isFolded={levels.card.isMineFolded}
      onFold={isMineFolded => levels.setCard({ isMineFolded })}
      sectionRef={drop}
      note={
        mine.hasNotice && (
          <p className={styles.note}>
            {t('Your custom items are now here. The ones already in your scenes stay as they are.')}
            <SmallButton
              tinted
              onClick={mine.closeNotice}
            >
              {t('Got it')}
            </SmallButton>
          </p>
        )
      }
    >
      <ul
        className={cx(styles.cards, { [styles.over]: isOver })}
        aria-label={t('My levels')}
      >
        {all.map(level => (
          <MyLevelCard
            key={level.id}
            level={level}
          />
        ))}
        {broken.map(level => (
          <BrokenLevelCard
            key={level.key}
            level={level}
          />
        ))}
        {failed.map(item => (
          <FailedItemCard
            key={item.id}
            item={item}
          />
        ))}
        {!term && count === 0 && (
          <li className={styles.intro}>
            {t('Drag a level of this scene here to have it in all your scenes.')}
          </li>
        )}
      </ul>
    </Section>
  );
}
