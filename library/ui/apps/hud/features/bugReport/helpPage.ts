import { bugReportUrl } from '@explorer-core/lib/bugReport'
import { track } from '@explorer-core/lib/analytics'
import { isNativeHud } from '@hud-host'
import type { EngineSession } from '../session/useEngineSession'

/** Opens the public help page: through the engine on the native host, which has no browser of its
 *  own to open, in a new tab on the web. Before sign-in it counts as a pre-auth `open_support`. */
export function openHelpPage(session: Pick<EngineSession, 'nav' | 'login'>): void {
  const options = session.login.authenticated ? undefined : { preAuth: true } as const
  if (isNativeHud()) session.nav('support', options)
  else {
    track('open_support', {}, options)
    window.open(bugReportUrl(), '_blank', 'noopener')
  }
}
