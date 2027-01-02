import type { ReactNode } from 'react';

import type { CardActionProps } from '../ProjectCard';

export type Props = {
  title: string;
  description?: string;
  imageUrl?: string;
  videoUrl?: string;
  /** Takes the thumbnail's place: a doc or link card (Figma learn-and-more-card). */
  icon?: ReactNode;
  meta?: ReactNode;
  /** An icon button shown on hover beside the title (the template card's code button). */
  action?: CardActionProps;
  /** Marks a card that opens an external page with the open-in-new icon. */
  external?: boolean;
  onClick?: () => void;
};
