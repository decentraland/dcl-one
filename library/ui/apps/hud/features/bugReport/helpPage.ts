import { bugReportUrl } from '@explorer-core/lib/bugReport'
import { isNativeHud } from '@hud-host'
import type { EngineSession } from '../session/useEngineSession'

/** Opens the public help page: through the engine on the native host, which has no browser of its
 *  own to open, in a new tab on the web. */
export function openHelpPage(session: Pick<EngineSession, 'nav'>): void {
  if (isNativeHud()) session.nav('support')
  else window.open(bugReportUrl(), '_blank', 'noopener')
}
