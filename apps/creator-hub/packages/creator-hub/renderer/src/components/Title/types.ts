import type { ReactNode } from 'react';

export type Props = {
  value: string;
  id?: string;
  /** `section` for a heading inside a page: an h2 in a 32px row. */
  level?: 'page' | 'section';
  /** Buttons at the end of the row. */
  actions?: ReactNode;
  onBack?: () => void;
};
