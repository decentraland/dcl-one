// "World not found" — the realm the user asked for doesn't exist or isn't reachable. Also carries
// the other not-a-crash session error, "HUD not connected" (the bridge scene never answered).
//
// Not a crash: nothing is broken, the app just can't honour the request, so this is an ordinary
// dialog on the popup layer (PopupHost owns the scrim, entrance, focus trap and Escape) rather than
// the full-screen CrashModal. Nothing is frozen behind it — see inputLock for why that distinction
// matters. OK returns the user to the destination picker; there's no Reload, it would re-hit the
// same URL.

import { openPopup, ExplorerDialog } from '../../design'
import { Button } from '@dcl/one-ui'

/** Open the world-not-found dialog. `onDismiss` runs exactly once, on any USER close path (OK,
 *  Escape, scrim click) — the caller clears the error state there, so a keyboard dismiss can't
 *  strand the session holding a stale error.
 *
 *  The returned handle is a silent retract: it closes the popup WITHOUT firing `onDismiss`. It's
 *  what App's open-from-effect cleanup calls, and under StrictMode that cleanup runs once at mount
 *  (mount → cleanup → mount) — if it settled the contract, `dismissFatal` would wipe the session's
 *  error before the second mount and the dialog would self-destruct. (Contrast openPermissionDialog,
 *  where the cleanup close deliberately denies: its state is empty at mount, so the spurious run
 *  settles nothing.) */
export function openRealmError(opts: { title: string; message: string; onDismiss: () => void }): () => void {
  let settled = false
  const done = (): void => {
    if (settled) return
    settled = true
    opts.onDismiss()
  }
  const close = openPopup(
    (close) => (
      <ExplorerDialog
        title={opts.title}
        role="alertdialog"
        actions={
          <Button appearance="hud" variant="primary" size="dialog" onClick={close}>
            OK
          </Button>
        }
      >
        {/* The message is human-readable: it names the world. */}
        {opts.message}
      </ExplorerDialog>
    ),
    { onClose: done }
  )
  return () => {
    settled = true // retract silently — the popup leaves, the dismiss contract stays unfired
    close()
  }
}
