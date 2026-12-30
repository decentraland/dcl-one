import React, { useEffect, useRef, useState } from 'react';
import { useDrag } from 'react-dnd';

import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { cx } from '../../lib/utils/cx';
import { openBlueprintMenu } from './BlueprintMenu';
import { BlueprintPicture } from './BlueprintPicture';
import { useBlueprints } from './context';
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
      aria-label="Blueprint name"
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

/** A blueprint in the panel, to look at, to open and to drag into the scene. */
export function BlueprintCard({ id, name, usage }: Props) {
  const blueprints = useBlueprints();
  const ref = useRef<HTMLLIElement>(null);
  const [{ isDragging }, drag] = useDrag(
    () => ({
      type: DropTypesEnum.Blueprint,
      item: { value: id, context: {} },
      collect: monitor => ({ isDragging: monitor.isDragging() }),
    }),
    [id],
  );
  const card = blueprints?.card;
  const isFresh = card?.fresh === id;
  const isRenaming = card?.renaming === id;
  const isSelected = card?.selected === id;

  useEffect(() => {
    if (isFresh || isRenaming) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isFresh, isRenaming]);

  if (!blueprints) return null;
  const { tabs, actions, setCard } = blueprints;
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
        openBlueprintMenu(event, id);
      }}
    >
      <button
        type="button"
        ref={drag}
        className={styles.face}
        aria-label={`${name}, ${usage}`}
        aria-pressed={isSelected}
        title={`Drag “${name}” into the scene${tabs ? ', or double-click to open it' : ''}`}
        data-test-id="blueprint-tile"
        onClick={() => setCard({ selected: id })}
        onDoubleClick={() => tabs?.open(id)}
        onKeyDown={event => {
          if (event.key === 'F2') setCard({ selected: id, renaming: id });
          else if (event.key === 'Enter' && tabs) tabs.open(id);
          else return;
          event.preventDefault();
        }}
      >
        <BlueprintPicture
          id={id}
          className={styles.picture}
        />
        {!isRenaming && (
          <span
            className={styles.name}
            data-test-id="blueprint-name"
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
          aria-label={`Open the ${name} blueprint`}
          onClick={() => tabs.open(id)}
        >
          Open
        </SmallButton>
      )}
    </li>
  );
}
