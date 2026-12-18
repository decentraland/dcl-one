import type { NavAction } from '@explorer-core/engine/protocol'
import { track } from '@explorer-core/lib/analytics'
import { bugReportUrl } from '@explorer-core/lib/bugReport'
import { isNativeHud } from '@hud-host'

type TrackOptions = { preAuth?: true }

/** Opens the bug report entry and tracks `open_support`: the engine's support page on the native
 *  HUD (through `nav`, which closes the open panels and tracks), the help page in a new tab on the
 *  web. `options.preAuth` marks a press before sign-in. */
export function openBugReport(nav: (action: NavAction, options?: TrackOptions) => void, options?: TrackOptions): void {
  if (isNativeHud()) {
    if (options == null) nav('support')
    else nav('support', options)
  } else {
    track('open_support', {}, options)
    window.open(bugReportUrl(), '_blank', 'noopener')
  }
}
