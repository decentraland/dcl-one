import { Tooltip } from '@dcl/one-ui';

import { RefreshIcon } from '/@/atoms/icons-material';
import { t } from '/@/modules/store/translation/utils';
import { LIGHT_REGULAR_TOOLTIP } from '/@/themes/tooltip';
import { RENDERER } from '/shared/types/settings';

type Props = {
  renderer: RENDERER;
  onRefresh: () => void;
};

// Babylon only: under Bevy the viewport toolbar's Reload, beside Run, takes this place.
export function TitleBarReload({ renderer, onRefresh }: Props) {
  if (renderer === RENDERER.BEVY) return null;
  return (
    <Tooltip
      {...LIGHT_REGULAR_TOOLTIP}
      label={t('editor.header.actions.refresh')}
      side="bottom"
      portal
      className="refresh-tip"
    >
      <div
        className="refresh"
        onClick={onRefresh}
        aria-label="refresh-inspector"
      >
        <RefreshIcon />
      </div>
    </Tooltip>
  );
}
