// World password prompt — a password-protected world the player is travelling to. The engine
// holds the travel until this is answered (ipfs::world_access): the password goes back as a
// worldPasswordResolve, and a refused one comes back as a fresh prompt with the reason. Same
// violet card as the scene permission prompt. A link's world has nowhere to go back to: its
// prompt, and its refusal (WorldDeniedDialog), block until the player enters or jumps elsewhere.

import { useState } from 'react'
import { TextInput, openPopup } from '../../design'
import type { WorldAccessDeniedMessage, WorldPasswordRequestMessage } from '@explorer-core/engine/protocol'
import { LINK_JUMP_LABEL, type LinkJump } from './linkJumps'
import styles from './WorldPasswordDialog.module.css'
import { Button } from '@dcl/one-ui'

function LockIcon(): React.JSX.Element {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <rect x="4" y="10" width="16" height="11" rx="2" fill="currentColor" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/** The card's exit, as long as `--dur-fast`. */
const EXIT_MS = 140
let nextDialog = 0

const reducedMotion = (): boolean =>
  typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** Close a world access popup once its card has played its exit; at once under reduced motion.
 *  The popup layer removes a popup on the spot, so the card leaves first. Runs `close` once. */
function exiting(dialog: number, close: () => void): () => void {
  let left = false
  return () => {
    if (left) return
    left = true
    const card = document.querySelector(`[data-world-access="${dialog}"]`)
    if (card == null || reducedMotion()) return close()
    // a leaving card takes no more input: Enter after Escape must not submit
    card.setAttribute('inert', '')
    card.classList.add(styles.leaving)
    setTimeout(close, EXIT_MS)
  }
}

function JumpButton({ jump, onJump, busy }: { jump: LinkJump; onJump: (to: LinkJump) => void; busy: boolean }): React.JSX.Element {
  return (
    <Button appearance="hud" variant="ghost" type="button" className={styles.cancel} disabled={busy} onClick={() => onJump(jump)}>
      {LINK_JUMP_LABEL[jump]}
    </Button>
  )
}

export function WorldPasswordDialog({
  request,
  onResolve,
  jumps = [],
  onJump,
  dialog
}: {
  request: WorldPasswordRequestMessage
  /** Names the card for its exit, see `exiting`. */
  dialog?: number
  onResolve: (password: string | null) => void
  /** A link's prompt: these replace Cancel, in order (the first beside Enter, the rest below). */
  jumps?: LinkJump[]
  onJump?: (to: LinkJump) => void
}): React.JSX.Element {
  const [password, setPassword] = useState('')
  // a jump is under way: the engine withdraws this prompt once the travel supersedes it
  const [jumping, setJumping] = useState(false)
  const link = request.link === true
  const submit = (): void => {
    if (password.length > 0 && !jumping) onResolve(password)
  }
  const jump = (to: LinkJump): void => {
    setJumping(true)
    onJump?.(to)
  }
  const [first, ...rest] = link ? jumps : []

  // Just the card — the popup layer draws the scrim, and dismissing it (Escape / scrim-click) gives
  // up via openWorldPasswordDialog's onClose. stopPropagation keeps a click on the card from dismissing.
  return (
    <form
      className={styles.modal}
      data-world-access={dialog}
      role="dialog"
      aria-modal="true"
      aria-label="World password"
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <span className={styles.icon}>
        <LockIcon />
      </span>
      <div className={styles.prompt}>
        <span className={styles.world}>{request.world}</span> is password protected
      </div>
      <div className={styles.hint}>Enter the password to join this world</div>
      <TextInput
        className={styles.field}
        type="password"
        aria-label="Password"
        placeholder="Password"
        autoFocus
        autoComplete="off"
        value={password}
        invalid={request.error != null}
        onChange={setPassword}
      />
      {request.error ? (
        // keyed by the reason, so each refusal animates in afresh
        <div key={request.error} className={styles.error} role="alert">
          {request.error}
        </div>
      ) : null}
      <div className={styles.actions}>
        {link ? (
          first != null && <JumpButton jump={first} onJump={jump} busy={jumping} />
        ) : (
          <Button appearance="hud" variant="ghost" type="button" className={styles.cancel} onClick={() => onResolve(null)}>
            Cancel
          </Button>
        )}
        <Button appearance="hud" variant="primary" type="submit" disabled={password.length === 0 || jumping}>
          Enter
        </Button>
      </div>
      {rest.length > 0 ? (
        <div className={styles.more}>
          {rest.map((other) => (
            <JumpButton key={other} jump={other} onJump={jump} busy={jumping} />
          ))}
        </div>
      ) : null}
    </form>
  )
}

/** A link's world refused the player: one way out, the first jump. */
export function WorldDeniedDialog({
  denial,
  jump,
  onJump,
  dialog
}: {
  denial: WorldAccessDeniedMessage
  jump: LinkJump
  onJump: (to: LinkJump) => void
  dialog?: number
}): React.JSX.Element {
  const [jumping, setJumping] = useState(false)
  return (
    <div className={styles.modal} data-world-access={dialog} role="alertdialog" aria-modal="true" aria-label="World access denied" onClick={(e) => e.stopPropagation()}>
      <span className={styles.icon}>
        <LockIcon />
      </span>
      <div className={styles.prompt}>
        <span className={styles.world}>{denial.world}</span> {denial.inviteOnly ? 'is invite only' : "couldn't be entered"}
      </div>
      <div className={styles.hint}>{denial.inviteOnly ? 'You need an invitation to join this world' : denial.reason}</div>
      <div className={styles.actions}>
        <Button
          appearance="hud"
          variant="primary"
          type="button"
          autoFocus
          disabled={jumping}
          onClick={() => {
            setJumping(true)
            onJump(jump)
          }}
        >
          {LINK_JUMP_LABEL[jump]}
        </Button>
      </div>
    </div>
  )
}

/** A link's dialog cannot be dismissed: the player enters or jumps elsewhere. */
const BLOCKING = { backdropClickCloses: false, confirmClose: () => false }

/** Open a world password prompt as a popup; returns the close handle. Escape / scrim-click give up
 *  (the travel is refused), except on a link's prompt, which blocks. Resolves at most once, and not
 *  at all when closed through the handle: the owner closing it (a newer prompt replacing this one,
 *  or the engine withdrawing it) is not an answer. */
export function openWorldPasswordDialog(
  request: WorldPasswordRequestMessage,
  resolve: (password: string | null) => void,
  jumps: LinkJump[] = [],
  onJump?: (to: LinkJump) => void
): () => void {
  let settled = false
  const done = (password: string | null): void => {
    if (settled) return
    settled = true
    resolve(password)
  }
  const dialog = ++nextDialog
  // Escape and the scrim give up at once; the card leaves first, then the popup goes
  const giveUp = (): false => {
    done(null)
    leave()
    return false
  }
  const options = request.link === true ? BLOCKING : { onClose: () => done(null), confirmClose: giveUp }
  const close = openPopup(
    () => (
      <WorldPasswordDialog
        request={request}
        dialog={dialog}
        jumps={jumps}
        onJump={onJump}
        onResolve={(password) => {
          done(password)
          leave()
        }}
      />
    ),
    options
  )
  const leave = exiting(dialog, close)
  return () => {
    settled = true
    leave()
  }
}

/** Open a link's refusal as a blocking popup; returns the close handle. Nothing opens without a
 *  jump to offer. */
export function openWorldDeniedDialog(denial: WorldAccessDeniedMessage, jumps: LinkJump[], onJump: (to: LinkJump) => void): () => void {
  const [jump] = jumps
  if (jump == null) return () => {}
  const dialog = ++nextDialog
  return exiting(dialog, openPopup(() => <WorldDeniedDialog denial={denial} jump={jump} onJump={onJump} dialog={dialog} />, BLOCKING))
}
