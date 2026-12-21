import type { AppSettings, PreviewStartOptions } from '/shared/types/settings';

import { IS_NON_PRODUCTION_BUILD } from '/@/modules/buildMode';

/**
 * The options a Play press starts the preview with. Main applies `useDclDevPlay` as it arrives,
 * so this is what keeps a production release from honoring a setting a development build saved.
 */
export function getPreviewStartOptions(
  settings: Pick<AppSettings, 'previewOptions' | 'useDclDevPlay'>,
): PreviewStartOptions {
  return {
    ...settings.previewOptions,
    useDclDevPlay: IS_NON_PRODUCTION_BUILD && !!settings.useDclDevPlay,
  };
}
