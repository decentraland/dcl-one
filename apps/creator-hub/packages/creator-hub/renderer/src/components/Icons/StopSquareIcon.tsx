import type { CommonProps } from './types';

// Figma "general/stop".
export function StopSquareIcon({ className }: CommonProps) {
  return (
    <svg
      className={className}
      width="1em"
      height="1em"
      viewBox="0 0 14 14"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M4.6666 3.5H9.33327C9.97494 3.5 10.4999 4.025 10.4999 4.66667V9.33334C10.4999 9.975 9.97494 10.5 9.33327 10.5H4.6666C4.02494 10.5 3.49994 9.975 3.49994 9.33334V4.66667C3.49994 4.025 4.02494 3.5 4.6666 3.5Z"
        fill="currentColor"
      />
    </svg>
  );
}
