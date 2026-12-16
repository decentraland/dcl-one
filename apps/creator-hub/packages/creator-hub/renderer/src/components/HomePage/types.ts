import type { ReactNode } from 'react';

import type { CardActionProps } from '../ProjectCard';

export type RowProps = {
  title: string;
  description?: string;
  children: ReactNode;
  onClickTitle?: () => void;
};

export type HomeCardProps = {
  title: string;
  description?: string;
  imageUrl?: string;
  videoUrl?: string;
  icon?: ReactNode;
  meta?: ReactNode;
  /** An icon button shown on hover beside the title (the template card's code button). */
  action?: CardActionProps;
  /** Marks a card that opens an external page with the open-in-new icon. */
  external?: boolean;
  onClick?: () => void;
};

export type NewProjectPayload = {
  name: string;
  path: string;
  repo?: string;
};
