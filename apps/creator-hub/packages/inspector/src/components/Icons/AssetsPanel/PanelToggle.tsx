import React from 'react';

type Props = {
  /** Whether the panel is showing. The arrow points where the panel's edge will go. */
  open: boolean;
};

// Figma "expand-horizontally" and its collapsed state: the panel's bar stays on the left.
function PanelToggle({ open }: Props) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="1.667"
        y="1.667"
        width="12.667"
        height="12.667"
        rx="3"
        stroke="currentColor"
      />
      <path
        d="M5.667 1.667v12.667"
        stroke="currentColor"
      />
      <path
        d="M9.847 5.333 7.333 8l2.514 2.667.534-.561L8.782 8.41h3.885v-.82H8.782l1.6-1.693-.535-.564Z"
        transform={open ? undefined : 'matrix(-1 0 0 1 20 0)'}
        fill="currentColor"
      />
    </svg>
  );
}

export default PanelToggle;
