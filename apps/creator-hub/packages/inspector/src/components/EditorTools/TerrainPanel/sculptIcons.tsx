import React from 'react';

import type { SculptKind } from '../../../lib/tools/terrain/session';

/**
 * The Sculpt brushes' icons: each draws the ground's side view as the brush leaves it.
 * Drawn on Tabler's grid (24 units, 2-unit round strokes), as the toolbar's other icons,
 * and sized like them by the font size.
 */
const Icon: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <svg
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
);

export const SCULPT_ICONS: Record<SculptKind, React.ReactNode> = {
  raise: (
    <Icon>
      <path d="M3 20h3c2 0 3-6 6-6s4 6 6 6h3" />
      <path d="M12 10V3" />
      <path d="M9 6l3-3 3 3" />
    </Icon>
  ),
  lower: (
    <Icon>
      <path d="M3 13h3c2 0 3 6 6 6s4-6 6-6h3" />
      <path d="M12 3v7" />
      <path d="M9 7l3 3 3-3" />
    </Icon>
  ),
  smooth: (
    <Icon>
      <path d="M3 14l2-6 2 9 2-6" />
      <path d="M9 11c2-2.5 4-2.5 6 0s4 2.5 6 0" />
      <path d="M3 20h18" />
    </Icon>
  ),
  flatten: (
    <Icon>
      <path d="M3 20h3l3-7h6l3 7h3" />
      <path d="M6 8h12" />
      <path d="M6 6v4" />
      <path d="M18 6v4" />
    </Icon>
  ),
  ramp: (
    <Icon>
      <path d="M3 19h4l10-10h4" />
      <path d="M7 19h14" />
      <path d="M17 9v10" />
    </Icon>
  ),
  stamp: (
    <Icon>
      <path d="M10 9V6a2 2 0 1 1 4 0v3" />
      <rect
        x="5"
        y="9"
        width="14"
        height="5"
        rx="1"
      />
      <path d="M3 19h18" />
    </Icon>
  ),
  holes: (
    <Icon>
      <path d="M7 5h14l-4 14H3z" />
      <ellipse
        cx="12"
        cy="12"
        rx="3.5"
        ry="2.5"
      />
    </Icon>
  ),
};
