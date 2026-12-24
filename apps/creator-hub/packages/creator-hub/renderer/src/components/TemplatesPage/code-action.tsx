import { CodeIcon } from '/@/atoms/icons-material';
import { t } from '/@/modules/store/translation/utils';

import { analytics, misc } from '#preload';

import type { CardActionProps } from '../ProjectCard';

/** A template card's code button: opens the template's repository. */
export function templateCodeAction(repo: string): CardActionProps {
  return {
    icon: <CodeIcon fontSize="inherit" />,
    label: t('templates.actions.code'),
    onClick: () => {
      void analytics.track('Template Code Viewed', { template: repo });
      void misc.openExternal(repo);
    },
  };
}
