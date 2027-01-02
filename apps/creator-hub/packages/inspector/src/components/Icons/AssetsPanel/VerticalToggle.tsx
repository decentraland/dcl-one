import React from 'react';

type Props = {
  /** Whether the panel is showing. */
  open: boolean;
};

// Figma "collapse-vertically" while the panel shows, "expand-vertically" while it is collapsed.
function VerticalToggle({ open }: Props) {
  return (
    <svg
      width="20"
      height="20"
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
            d="M3 15.98h18"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="m8 9.71 4 3.77 4-3.77-.84-.8-2.55 2.4V5.48h-1.22v5.83l-2.54-2.4-.85.8Z"
            fill="currentColor"
          />
        </>
      ) : (
        <>
          <path
            d="M3 8.98h18"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="m8 15.25 4-3.77 4 3.77-.84.8-2.55-2.4v5.83h-1.22v-5.83l-2.54 2.4-.85-.8Z"
            fill="currentColor"
          />
        </>
      )}
    </svg>
  );
}

export default VerticalToggle;
