import React from 'react';

import type { SculptKind } from '../../../lib/tools/terrain/session';

import styles from '../shared/Overlay.module.css';

/** The ground's cross-section before (dashed) and after a brush, drawn in as a short loop. */
const PROFILES: Record<SculptKind, { before: string; after: string }> = {
  raise: { before: 'M0 50 L120 50', after: 'M0 50 C30 50 40 18 60 18 S90 50 120 50' },
  lower: { before: 'M0 30 L120 30', after: 'M0 30 C30 30 40 55 60 55 S90 30 120 30' },
  smooth: {
    before: 'M0 35 L20 20 L40 50 L60 18 L80 48 L100 22 L120 35',
    after: 'M0 35 C40 30 80 40 120 35',
  },
  flatten: {
    before: 'M0 50 L30 20 L60 45 L90 18 L120 50',
    after: 'M0 50 L25 32 L95 32 L120 50',
  },
  // A ramp turns a step between its two clicks into a slope one can walk up.
  ramp: { before: 'M0 52 L30 52 L34 14 L120 14', after: 'M0 52 L8 52 L112 14 L120 14' },
  stamp: {
    before: 'M0 50 L120 50',
    after: 'M0 50 L30 50 L45 22 L75 22 L90 50 L120 50',
  },
  holes: { before: 'M0 30 L120 30', after: 'M0 30 L45 30 M75 30 L120 30' },
};

export const SculptProfile: React.FC<{ kind: SculptKind }> = ({ kind }) => {
  const { before, after } = PROFILES[kind];
  return (
    <svg
      width="120"
      height="56"
      viewBox="0 0 120 60"
    >
      <path
        d={before}
        className={styles.profileBefore}
      />
      <path
        d={after}
        pathLength={1}
        className={styles.profileAfter}
      />
    </svg>
  );
};
