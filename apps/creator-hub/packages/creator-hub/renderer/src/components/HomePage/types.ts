import type { ReactNode } from 'react';

export type RowProps = {
  title: string;
  description?: string;
  children: ReactNode;
  onClickTitle?: () => void;
};

export type NewProjectPayload = {
  name: string;
  path: string;
  repo?: string;
};
