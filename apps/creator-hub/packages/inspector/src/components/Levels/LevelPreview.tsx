import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { countCopies, getPartNames } from '../../lib/sdk/levels';
import { cx } from '../../lib/utils/cx';
import { LevelPicture } from './LevelPicture';
import { useLevels } from './context';
import { countParts } from './labels';
import { SmallButton } from './SmallButton';
import { usePlacing } from './usePlacing';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

/** The level whose card is selected, beside the cards. */
export function LevelPreview() {
  const levels = useLevels();
  const overview = useSceneOverview();
  const placing = usePlacing();
  const level = levels?.state.levels.get(levels.card.selected ?? '');
  if (!levels || !level) {
    return (
      <aside className="PreviewPane PreviewPane-empty">
        <EditorNodeTypePrefab aria-hidden />
        <p>{t('Select a level to see it here.')}</p>
      </aside>
    );
  }
  const { id, name } = level;
  const count = countCopies(overview, id);
  return (
    <aside
      className={cx('PreviewPane', styles.preview)}
      aria-label={t('Preview of {name}', { name })}
    >
      <LevelPicture
        id={id}
        className={styles.previewPicture}
      />
      <h3
        className={styles.previewName}
        title={name}
      >
        {name}
      </h3>
      <p className={styles.previewFacts}>
        {countParts(getPartNames(level).length)} ·{' '}
        {count ? t('{count} in scene', { count }) : t('Not placed yet')}
      </p>
      <div className={styles.previewActions}>
        {levels.tabs && (
          <SmallButton
            tinted
            onClick={() => levels.tabs?.open(id)}
          >
            {t('Open')}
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
    </aside>
  );
}
