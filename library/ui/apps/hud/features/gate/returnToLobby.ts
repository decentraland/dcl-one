import { reloadPage } from '@explorer-core/lib/reloadPage'
import { inShell, postToShell } from '@explorer-core/lib/shell'
import { dropDestination } from '@explorer-core/lib/startScreenUrl'

// Back to the lobby from a failed entry, keeping the sign-in: the place leaves the address bar and the page reloads. The shell does the reload when hosted. The desktop engine cannot return once a world is entered.
export function returnToLobby(): void {
  if (inShell) return postToShell({ type: 'bevy-shell:lobby' })
  dropDestination()
  reloadPage()
}
