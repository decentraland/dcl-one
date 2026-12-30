import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import type { Level } from '../../lib/sdk/levels';
import { countCopies, getPartNames } from '../../lib/sdk/levels';
import { cx } from '../../lib/utils/cx';
import { LevelPicture } from './LevelPicture';
import { getMyCard, getShared, useLevels, useMyLevels } from './context';
import { countOf } from './labels';
import { SmallButton } from './SmallButton';
import { usePlacing } from './usePlacing';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

type PaneProps = { name: string; facts: string; picture: React.ReactNode };

function Pane({ name, facts, picture, children }: React.PropsWithChildren<PaneProps>) {
  return (
    <aside
      className={cx('PreviewPane', styles.preview)}
      aria-label={`Preview of ${name}`}
    >
      {picture}
      <h3
        className={styles.previewName}
        title={name}
      >
        {name}
      </h3>
      <p className={styles.previewFacts}>{facts}</p>
      {children}
    </aside>
  );
}

/** The card whose level is selected, beside the cards. */
export function LevelPreview() {
  const levels = useLevels();
  const selected = levels?.card.selected ?? '';
  const mine = useMyLevels();
  const level = levels?.state.levels.get(selected);
  if (level) return <ScenePane level={level} />;
  const own = [...(mine?.levels.values() ?? [])].find(({ id }) => getMyCard(id) === selected);
  if (mine && own) {
    const { id, name } = own;
    const note = mine.notes.get(id);
    return (
      <Pane
        name={name}
        facts="My levels · in all your scenes"
        picture={
          <LevelPicture
            src={mine.pictures.get(id)}
            className={styles.previewPicture}
          />
        }
      >
        {note && <p className={styles.previewWarning}>{note}</p>}
        <div className={styles.previewActions}>
          <SmallButton
            tinted
            onClick={() => void mine.place(id)}
          >
            Place in scene
          </SmallButton>
        </div>
      </Pane>
    );
  }
  const failed = mine?.failed.find(({ id }) => getMyCard(id) === selected);
  const broken = mine?.broken.find(({ key }) => getMyCard(key) === selected);
  if (mine && (failed || broken)) {
    const { name, reason } = (failed ?? broken)!;
    const id = failed?.id ?? broken!.key;
    return (
      <Pane
        name={name}
        facts={failed ? 'Custom item' : 'My levels'}
        picture={
          <LevelPicture
            src={mine.pictures.get(id)}
            className={styles.previewPicture}
          />
        }
      >
        <p className={styles.previewWarning}>{reason}</p>
        <div className={styles.previewActions}>
          <SmallButton onClick={() => void mine.retry(id)}>Try again</SmallButton>
          {failed ? (
            <SmallButton onClick={() => void mine.hide(id)}>Hide</SmallButton>
          ) : (
            <SmallButton onClick={() => mine.remove(id)}>Delete</SmallButton>
          )}
        </div>
      </Pane>
    );
  }
  return (
    <aside className="PreviewPane PreviewPane-empty">
      <EditorNodeTypePrefab aria-hidden />
      <p>Select a level to see it here.</p>
    </aside>
  );
}

function ScenePane({ level }: { level: Level }) {
  const levels = useLevels();
  const overview = useSceneOverview();
  const placing = usePlacing();
  const myLevels = useMyLevels();
  if (!levels) return null;
  const { id, name } = level;
  const shared = myLevels ? getShared(myLevels, id) : null;
  const count = countCopies(overview, id);
  const facts = [
    countOf(getPartNames(level).length, 'part'),
    count ? `${count} in scene` : 'Not placed yet',
    shared === 'same' && 'also in My levels',
    shared === 'other' && 'different in My levels',
  ];
  return (
    <Pane
      name={name}
      facts={facts.filter(Boolean).join(' · ')}
      picture={
        <LevelPicture
          id={id}
          className={styles.previewPicture}
        />
      }
    >
      <div className={styles.previewActions}>
        {levels.tabs && (
          <SmallButton
            tinted
            onClick={() => levels.tabs?.open(id)}
          >
            Open
          </SmallButton>
        )}
        <SmallButton
          disabled={!placing.canPlace(id)}
          title={placing.label}
          onClick={() => void levels.actions.place(id)}
        >
          <span className={styles.ellipsis}>{placing.label}</span>
        </SmallButton>
      </div>
      {myLevels && shared !== 'same' && (
        <div className={styles.previewActions}>
          <SmallButton
            disabled={shared === 'unknown'}
            onClick={() => void myLevels.save(id)}
          >
            {shared === 'other' ? 'Update in My levels' : 'Save to My levels'}
          </SmallButton>
        </div>
      )}
    </Pane>
  );
}
