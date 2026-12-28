import type { CommonProps } from './types';

// Figma close-button cross (AI Assistant title bar).
export function CloseCrossIcon({ className }: CommonProps) {
  return (
    <svg
      className={className}
      width="1em"
      height="1em"
      viewBox="0 0 13.5 13.5"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
    >
      <path
        d="M8.96593 3.34094C9.29544 3.01144 9.82954 3.01144 10.159 3.34094C10.4886 3.67045 10.4886 4.20455 10.159 4.53406L7.94311 6.75L10.159 8.96594C10.4886 9.29545 10.4886 9.82955 10.159 10.1591C9.82954 10.4886 9.29544 10.4886 8.96593 10.1591L6.74999 7.94312L4.53405 10.1591C4.20455 10.4886 3.67044 10.4886 3.34094 10.1591C3.01143 9.82955 3.01143 9.29545 3.34094 8.96594L5.55688 6.75L3.34094 4.53406C3.01143 4.20455 3.01143 3.67045 3.34094 3.34094C3.67044 3.01144 4.20455 3.01144 4.53405 3.34094L6.74999 5.55688L8.96593 3.34094Z"
        fill="currentColor"
      />
    </svg>
  );
}
