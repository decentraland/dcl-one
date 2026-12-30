import type { ReactNode } from 'react';
import type { TextProps } from '/@/atoms/Text';

import type { Status } from '/shared/types/async';
import type { PublishStatus } from '/shared/types/publish-status';

import type { Option } from '../Dropdown/types';
import type { CardActionProps } from './CardAction';

export type Props = {
  title: string;
  description?: string;
  imageUrl?: string;
  videoUrl?: string;
  content?: ReactNode;
  width?: number;
  height?: number;
  /** How the scene compares with what is live of it; none while that is not known. */
  publishStatus?: PublishStatus | null;
  dropdownOptions?: Option[];
  /** One icon button shown on hover in place of the menu (the template card's code button). */
  action?: CardActionProps;
  titleVariant?: TextProps['variant'];
  status?: Status;
  'data-testid'?: string;
  onClick: () => void;
};
