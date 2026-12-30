import React from 'react';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { countCopies, getPartNames } from '../../lib/sdk/blueprints';
import { cx } from '../../lib/utils/cx';
import { BlueprintPicture } from './BlueprintPicture';
import { useBlueprints } from './context';
import { countOf } from './labels';
import { SmallButton } from './SmallButton';
import { usePlacing } from './usePlacing';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

/** The blueprint whose card is selected, beside the cards. */
export function BlueprintPreview() {
  const blueprints = useBlueprints();
  const overview = useSceneOverview();
  const placing = usePlacing();
  const blueprint = blueprints?.state.blueprints.get(blueprints.card.selected ?? '');
  if (!blueprints || !blueprint) {
    return (
      <aside className="PreviewPane PreviewPane-empty">
        <EditorNodeTypePrefab aria-hidden />
        <p>Select a blueprint to see it here.</p>
      </aside>
    );
  }
  const { id, name } = blueprint;
  const count = countCopies(overview, id);
  return (
    <aside
      className={cx('PreviewPane', styles.preview)}
      aria-label={`Preview of ${name}`}
    >
      <BlueprintPicture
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
        {countOf(getPartNames(blueprint).length, 'part')} ·{' '}
        {count ? `${count} in scene` : 'Not placed yet'}
      </p>
      <div className={styles.previewActions}>
        {blueprints.tabs && (
          <SmallButton
            tinted
            onClick={() => blueprints.tabs?.open(id)}
          >
            Open
          </SmallButton>
        )}
        <SmallButton
          disabled={!placing.canPlace(id)}
          title={placing.label}
          onClick={() => void blueprints.actions.place(id)}
        >
          <span className={styles.ellipsis}>{placing.label}</span>
        </SmallButton>
      </div>
    </aside>
  );
}
