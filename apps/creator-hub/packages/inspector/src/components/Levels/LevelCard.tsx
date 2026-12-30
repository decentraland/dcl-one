import React, { useEffect, useRef, useState } from 'react';
import { useDrag } from 'react-dnd';

import { t } from '../../lib/i18n';
import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { useLevels } from './context';
import { openLevelMenu } from './LevelMenu';
import { LevelPicture } from './LevelPicture';
import { SmallButton } from './SmallButton';

import styles from './Panel.module.css';

type NameInputProps = {
  name: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
};

function NameInput({ name, onSubmit, onCancel }: NameInputProps) {
  const [value, setValue] = useState(name);
  const isCancelled = useRef(false);
  return (
    <input
      className={styles.nameInput}
      value={value}
      aria-label={t('Level name')}
      autoFocus
      onFocus={event => event.currentTarget.select()}
      onChange={event => setValue(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.stopPropagation();
        isCancelled.current = event.key === 'Escape';
        event.currentTarget.blur();
      }}
      onBlur={() => {
        if (isCancelled.current || value.trim() === name || !value.trim()) onCancel();
        else onSubmit(value);
      }}
    />
  );
}

type Props = {
  id: string;
  name: string;
  /** How many copies there are, as it is written under the name. */
  usage: string;
};

/** A level in the panel, to look at, to open and to drag into the scene. */
export function LevelCard({ id, name, usage }: Props) {
  const levels = useLevels();
  const ref = useRef<HTMLLIElement>(null);
  const [{ isDragging }, drag] = useDrag(
    () => ({
      type: DropTypesEnum.Level,
      item: { value: id, context: {} },
      collect: monitor => ({ isDragging: monitor.isDragging() }),
    }),
    [id],
  );
  const card = levels?.card;
  const isFresh = card?.fresh === id;
  const isRenaming = card?.renaming === id;
  const isSelected = card?.selected === id;

  useEffect(() => {
    if (isFresh || isRenaming) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isFresh, isRenaming]);

  if (!levels) return null;
  const { tabs, actions, setCard } = levels;
  const stopRenaming = () => setCard({ renaming: null });

  return (
    <li
      ref={ref}
      className={cx(styles.card, {
        [styles.selected]: isSelected,
        [styles.fresh]: isFresh,
        [styles.dragged]: isDragging,
      })}
      onAnimationEnd={() => isFresh && setCard({ fresh: null })}
      onContextMenu={event => {
        setCard({ selected: id });
        openLevelMenu(event, id);
      }}
    >
      <button
        type="button"
        ref={drag}
        className={styles.face}
        aria-label={`${name}, ${usage}`}
        aria-pressed={isSelected}
        title={
          tabs
            ? t('Drag “{name}” into the scene, or double-click to open it', { name })
            : t('Drag “{name}” into the scene', { name })
        }
        data-test-id="level-tile"
        onClick={() => setCard({ selected: id })}
        onDoubleClick={() => tabs?.open(id)}
        onKeyDown={event => {
          if (event.key === 'F2') setCard({ selected: id, renaming: id });
          else if (event.key === 'Enter' && tabs) tabs.open(id);
          else return;
          event.preventDefault();
        }}
      >
        <LevelPicture
          id={id}
          className={styles.picture}
        />
        {!isRenaming && (
          <span
            className={styles.name}
            data-test-id="level-name"
          >
            {name}
          </span>
        )}
        {!isRenaming && <span className={styles.usage}>{usage}</span>}
      </button>
      {isRenaming && (
        <div className={styles.renaming}>
          <NameInput
            name={name}
            onCancel={stopRenaming}
            onSubmit={value => {
              stopRenaming();
              void actions.rename(id, value);
            }}
          />
          <span className={styles.usage}>{usage}</span>
        </div>
      )}
      {tabs && (
        <SmallButton
          className={styles.open}
          aria-label={t('Open the {name} level', { name })}
          onClick={() => tabs.open(id)}
        >
          {t('Open')}
        </SmallButton>
      )}
    </li>
  );
}
