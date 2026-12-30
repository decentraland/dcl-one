import React from 'react';

import type { Changes } from './changes';
import { useBlueprints } from './context';
import { getOverrideLabel } from './labels';

import styles from './ResetField.module.css';

/** Gives a field of a copy the blueprint's value back. */
export function ResetField({ changes }: { changes: Changes }) {
  const blueprints = useBlueprints();
  const label = changes.overrides.map(getOverrideLabel).join(', ');
  return (
    <button
      type="button"
      className={styles.reset}
      aria-label={`Reset ${label}`}
      title="Changed on this copy only. Go back to the blueprint’s value"
      onClick={() =>
        void blueprints?.run(async () => blueprints.session?.reset(changes.top, changes.overrides))
      }
    >
      Reset
    </button>
  );
}
