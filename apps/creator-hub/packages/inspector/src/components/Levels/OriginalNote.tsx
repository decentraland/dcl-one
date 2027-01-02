import React from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { countCopies } from '../../lib/sdk/levels';
import { useLevels } from './context';

import { LevelPicture } from './LevelPicture';
import { useSceneOverview } from './useOverview';
import { useSceneName } from './useSceneName';

import styles from './OriginalNote.module.css';

/** A scene can have thousands of copies, and the first ones are enough to go to one. */
const MAX_ROWS = 50;

type RowProps = { label: string; note?: string; onClick: () => void };

const Row = ({ label, note, onClick }: RowProps) => (
  <li>
    <button
      type="button"
      className={styles.row}
      title={label}
      onClick={onClick}
    >
      <EditorNodeTypePrefab
        size={16}
        aria-hidden
      />
      <span className={styles.label}>{label}</span>
      {note && <span className={styles.note}>{note}</span>}
    </button>
  </li>
);

/** What the right panel shows while nothing in an open level is selected. */
export function OriginalNote() {
  const levels = useLevels();
  const scene = useSceneSdk();
  const sceneName = useSceneName();
  const overview = useSceneOverview();
  const tabs = levels?.tabs;
  const active = tabs?.tabs.find(tab => tab.id === tabs.active);
  if (!levels || !scene || !active) return null;

  const { id, name } = active;
  const copies = overview.copies.get(id) ?? [];
  const inside = [...(overview.inside.get(id) ?? [])];
  const getName = (entity: Entity) => scene.components.Name.getOrNull(entity)?.value ?? '';
  return (
    <section
      className={styles.original}
      aria-label={t('Level')}
    >
      <h2 className={styles.name}>
        <EditorNodeTypePrefab
          size={20}
          aria-hidden
        />
        {name}
      </h2>
      <LevelPicture
        id={id}
        className={styles.picture}
      />
      <p>{t('This is the original. Pick a part to change it, then save to update every copy.')}</p>
      <h3 className={styles.title}>
        {t('Copies in {sceneName} ({overview})', {
          sceneName,
          overview: countCopies(overview, id),
        })}
      </h3>
      {copies.length + inside.length === 0 ? (
        <p>{t('None yet. Drag its card into the scene to place one.')}</p>
      ) : (
        <ul className={styles.copies}>
          {copies.slice(0, MAX_ROWS).map(({ top, link }) => (
            <Row
              key={top}
              label={getName(top)}
              note={
                link.overrides.length
                  ? t('keeps {count, plural, one {# change} other {# changes}}', {
                      count: link.overrides.length,
                    })
                  : undefined
              }
              onClick={() => void levels.actions.goTo(top)}
            />
          ))}
          {copies.length > MAX_ROWS && (
            <Row
              label={t('{count} more', { count: copies.length - MAX_ROWS })}
              onClick={() => void levels.actions.selectAll(id, { inScene: true })}
            />
          )}
          {inside.map(([other, count]) => (
            <Row
              key={other}
              label={
                levels.state.levels.has(other)
                  ? t('Inside {name}', { name: levels.state.levels.get(other)?.name })
                  : t('Inside another')
              }
              note={`×${count}`}
              onClick={() => void levels.actions.selectAll(other, { inScene: true })}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
