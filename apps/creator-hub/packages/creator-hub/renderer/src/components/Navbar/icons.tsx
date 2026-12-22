import type { ReactNode } from 'react';

function Outline({ children }: { children: ReactNode }) {
  return (
    <svg
      className="menu-icon"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      xmlns="http://www.w3.org/2000/svg"
    >
      {children}
    </svg>
  );
}

export function HomeIcon() {
  return (
    <Outline>
      <path d="M3.5 10.5 12 3.5l8.5 7V20a.5.5 0 0 1-.5.5h-5v-6h-6v6H4a.5.5 0 0 1-.5-.5z" />
    </Outline>
  );
}

export function ScenesIcon() {
  return (
    <Outline>
      <path d="m12 3.5 8.5 5-8.5 5-8.5-5z" />
      <path d="m3.5 13 8.5 5 8.5-5" />
    </Outline>
  );
}

export function TemplatesIcon() {
  return (
    <Outline>
      <rect
        x="3.5"
        y="3.5"
        width="7"
        height="17"
        rx="1"
      />
      <rect
        x="13.5"
        y="3.5"
        width="7"
        height="7"
        rx="1"
      />
      <rect
        x="13.5"
        y="13.5"
        width="7"
        height="7"
        rx="1"
      />
    </Outline>
  );
}

export function PlacesIcon() {
  return (
    <Outline>
      <path d="M3.5 18 9 12.5l4 4 7.5-8" />
      <path d="M15.5 8.5h5v5" />
    </Outline>
  );
}

export function ManageIcon() {
  return (
    <Outline>
      <circle
        cx="12"
        cy="7.5"
        r="3.5"
      />
      <path d="M5 15.5c0-1.4 3.1-2.5 7-2.5s7 1.1 7 2.5-3.1 2.5-7 2.5-7-1.1-7-2.5z" />
      <path d="M5 15.5v2.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-2.5" />
    </Outline>
  );
}

export function EarnIcon() {
  return (
    <Outline>
      <circle
        cx="12"
        cy="12"
        r="8.5"
      />
      <path d="M14.5 9.5c-.4-.9-1.3-1.5-2.5-1.5-1.5 0-2.5.8-2.5 2s1 1.6 2.5 2 2.5.8 2.5 2-1 2-2.5 2c-1.2 0-2.1-.6-2.5-1.5M12 6.5V8m0 8v1.5" />
    </Outline>
  );
}

export function LearnIcon() {
  return (
    <Outline>
      <path d="M2.5 9 12 4.5 21.5 9 12 13.5z" />
      <path d="M6.5 11v4.5c0 1.4 2.5 3 5.5 3s5.5-1.6 5.5-3V11M21.5 9v5" />
    </Outline>
  );
}

export function MoreIcon() {
  return (
    <Outline>
      <rect
        x="3.5"
        y="3.5"
        width="7"
        height="7"
        rx="1"
      />
      <rect
        x="13.5"
        y="3.5"
        width="7"
        height="7"
        rx="1"
      />
      <rect
        x="3.5"
        y="13.5"
        width="7"
        height="7"
        rx="1"
      />
      <rect
        x="13.5"
        y="13.5"
        width="7"
        height="7"
        rx="1"
      />
    </Outline>
  );
}

export function SettingsIcon() {
  return (
    <Outline>
      <circle
        cx="12"
        cy="12"
        r="3"
      />
      <path d="M12 2.5v2.2m0 14.6v2.2M4.7 4.7l1.6 1.6m11.4 11.4 1.6 1.6M2.5 12h2.2m14.6 0h2.2M4.7 19.3l1.6-1.6M17.7 6.3l1.6-1.6" />
    </Outline>
  );
}

export function SidebarIcon() {
  return (
    <Outline>
      <rect
        x="3.5"
        y="3.5"
        width="17"
        height="17"
        rx="2"
      />
      <path d="M9 3.5v17M15 9.5 12.5 12l2.5 2.5" />
    </Outline>
  );
}
