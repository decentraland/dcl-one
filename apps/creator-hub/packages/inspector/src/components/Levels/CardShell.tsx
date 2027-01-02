import React, { useEffect, useRef, useState } from 'react';
import { useDrag } from 'react-dnd';
import { GeneralWarning } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { useLevels } from './context';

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
  /** What tells it from the other cards. */
  card: string;
  /** The id of the level, for what it is dropped on. */
  id: string;
  /** It is one of My levels. */
  isShared?: boolean;
  name: string;
  /** What is written under the name. */
  usage: string;
  title: string;
  picture: React.ReactNode;
  /** What to look at in it. */
  warning?: string;
  /** It can't be used. */
  isBad?: boolean;
  onOpen?: () => void;
  onMenu: (event: React.MouseEvent) => void;
  onRename?: (name: string) => void;
  /** Buttons on top of the picture. */
  children?: React.ReactNode;
};

/** A card of the panel, to look at, to name and to drag into the scene. */
export function CardShell(props: Props) {
  const { card, id, isShared = false, name, usage, title, picture, warning, isBad = false } = props;
  const { onOpen, onMenu, onRename, children } = props;
  const levels = useLevels();
  const ref = useRef<HTMLLIElement>(null);
  const [{ isDragging }, drag] = useDrag(
    () => ({
      type: DropTypesEnum.Level,
      item: { value: id, context: { isShared } },
      canDrag: !isBad,
      collect: monitor => ({ isDragging: monitor.isDragging() }),
    }),
    [id, isShared, isBad],
  );
  const isFresh = levels?.card.fresh === card;
  const isRenaming = !!onRename && levels?.card.renaming === card;
  const isSelected = levels?.card.selected === card;

  useEffect(() => {
    if (isFresh || isRenaming) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isFresh, isRenaming]);

  if (!levels) return null;
  const { setCard } = levels;
  const stopRenaming = () => setCard({ renaming: null });

  return (
    <li
      ref={ref}
      className={cx(styles.card, {
        [styles.selected]: isSelected,
        [styles.fresh]: isFresh,
        [styles.dragged]: isDragging,
        [styles.bad]: isBad,
      })}
      onAnimationEnd={() => isFresh && setCard({ fresh: null })}
      onContextMenu={event => {
        setCard({ selected: card });
        onMenu(event);
      }}
    >
      <button
        type="button"
        ref={drag}
        className={styles.face}
        aria-label={[name, usage, warning].filter(Boolean).join(', ')}
        aria-pressed={isSelected}
        title={title}
        data-test-id="level-tile"
        onClick={() => setCard({ selected: card })}
        onDoubleClick={onOpen}
        onKeyDown={event => {
          if (event.key === 'F2' && onRename) setCard({ selected: card, renaming: card });
          else if (event.key === 'Enter' && onOpen) {
            // Held down, it would place one copy after the other.
            if (!event.repeat) onOpen();
          } else return;
          event.preventDefault();
        }}
      >
        {picture}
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
              onRename(value);
            }}
          />
          <span className={styles.usage}>{usage}</span>
        </div>
      )}
      {warning && (
        <span
          className={styles.warning}
          title={warning}
        >
          <GeneralWarning
            size={16}
            aria-hidden
          />
        </span>
      )}
      {children}
    </li>
  );
}
