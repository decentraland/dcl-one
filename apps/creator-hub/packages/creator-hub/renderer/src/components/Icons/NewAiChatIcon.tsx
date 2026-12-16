import type { CommonProps } from './types';

// Figma "general/new-ai-chat" (AI Assistant chat picker).
export function NewAiChatIcon({ className }: CommonProps) {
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
        d="M7.25008 6.21102L9.22681 6.21102L9.22681 5.75358L7.25008 5.75358L7.25008 3.94206L6.75163 3.94206L6.75163 5.75358L4.77547 5.75358L4.77547 6.21102L6.75163 6.21102L6.75163 8.02254L7.25008 8.02254L7.25008 6.21102Z"
        fill="currentColor"
      />
      <path
        d="M3.5 10.3052L11.6667 10.3052C12.3083 10.3052 12.8333 9.82412 12.8333 9.23592L12.8333 2.81926C12.8333 2.23107 12.3083 1.75 11.6667 1.75L2.33333 1.75C1.69167 1.75 1.16667 2.23106 1.16667 2.81925L1.16667 12.4443L3.5 10.3052ZM2.33333 3.35417C2.33333 3.06007 2.59583 2.81925 2.91667 2.81925L11.0833 2.81926C11.4042 2.81926 11.6667 3.06007 11.6667 3.35417L11.6667 8.70101C11.6667 8.99511 11.4042 9.23592 11.0833 9.23592L3.5 9.23592L2.33333 10.3052L2.33333 3.35417Z"
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
      />
    </svg>
  );
}
