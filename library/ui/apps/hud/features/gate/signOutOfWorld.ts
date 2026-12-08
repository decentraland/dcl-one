import { clearStoredLogins } from '@explorer-core/features/auth/sso'
import { reloadPage } from '@explorer-core/lib/reloadPage'
import { inShell, onShellMessage, postToShell } from '@explorer-core/lib/shell'
import { dropDestination } from '@explorer-core/lib/startScreenUrl'
import { showToast } from '../../design'

let hearsShell = false

// Sign out in world: the place leaves the address bar, then the shell removes the stored sign-in and reloads. The player stays in world only if the shell cannot remove it.
export function signOutOfWorld(): void {
  if (inShell) {
    if (!hearsShell) {
      hearsShell = true
      onShellMessage('bevy-shell:sign-out-failed', () => showToast('Could not sign out. Try again in a moment.', { tone: 'error' }))
    }
    return postToShell({ type: 'bevy-shell:sign-out' })
  }
  clearStoredLogins()
  dropDestination()
  reloadPage()
}
