import type { CommonProps } from './types';

// Figma "general/close-thick".
export function CloseThickIcon({ className }: CommonProps) {
  return (
    <svg
      className={className}
      width="1em"
      height="1em"
      viewBox="0 0 6.25 6.25"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M4.15089 1.54673C4.30344 1.39418 4.55071 1.39418 4.70326 1.54673C4.85581 1.69928 4.85581 1.94655 4.70326 2.0991L3.67736 3.125L4.70326 4.1509C4.85581 4.30345 4.85581 4.55072 4.70326 4.70327C4.55071 4.85582 4.30344 4.85582 4.15089 4.70327L3.125 3.67737L2.0991 4.70327C1.94655 4.85582 1.69928 4.85582 1.54673 4.70327C1.39418 4.55072 1.39418 4.30345 1.54673 4.1509L2.57263 3.125L1.54673 2.0991C1.39418 1.94655 1.39418 1.69928 1.54673 1.54673C1.69928 1.39418 1.94655 1.39418 2.0991 1.54673L3.125 2.57263L4.15089 1.54673Z"
        fill="currentColor"
      />
    </svg>
  );
}
