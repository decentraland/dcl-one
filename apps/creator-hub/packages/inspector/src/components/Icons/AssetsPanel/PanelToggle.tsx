import React from 'react';

type Props = {
  /** Whether the panel is showing. */
  open: boolean;
};

// Figma "collapse-horizontally" while the panel shows, "expand-horizontally" while it is hidden.
function PanelToggle({ open }: Props) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0.48 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="2.5"
        y="2.98"
        width="19"
        height="19"
        rx="4.5"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      {open ? (
        <>
          <path
            d="M8.5 3v18.96"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="M14.77 16.48 11 12.48l3.77-4 .8.84-2.4 2.55H19v1.23h-5.83l2.4 2.54-.8.84Z"
            fill="currentColor"
          />
        </>
      ) : (
        <>
          <path
            d="M15.5 3v18.96"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="m9.23 8.48 3.77 4-3.77 4-.8-.84 2.4-2.54H5v-1.23h5.83l-2.4-2.54.8-.85Z"
            fill="currentColor"
          />
        </>
      )}
    </svg>
  );
}

export default PanelToggle;
