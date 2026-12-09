// World password prompt — a password-protected world the player is travelling to. The engine
// holds the travel until this is answered (ipfs::world_access): the password goes back as a
// worldPasswordResolve, and a refused one comes back as a fresh prompt with the reason, shown on
// the field of the same card: the player retries in place. Same violet card as the scene
// permission prompt. A link's world has nowhere to go back to: its
// prompt, and its refusal (WorldDeniedDialog), block until the player enters or jumps elsewhere.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { TextInput, openPopup } from '../../design'
import type { WorldAccessDeniedMessage } from '@explorer-core/engine/protocol'
import type { WorldPasswordPrompt } from '../session/useEngineSession'
import { LINK_JUMP_LABEL, type LinkJump } from './linkJumps'
import styles from './WorldPasswordDialog.module.css'
import { Button, FieldError } from '@dcl/one-ui'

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
  request: WorldPasswordPrompt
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
  // The refusal the field shows: each re-ask is a new request, and editing the value clears it.
  // Until then Enter stays off, so the refused value is not sent again unchanged.
  const [refused, setRefused] = useState(request.error != null)
  // the last reason stays in place while its line fades out
  const [reason, setReason] = useState(request.error)
  const [seen, setSeen] = useState(request)
  if (seen !== request) {
    setSeen(request)
    if (request.error != null && request.checking !== true) {
      setRefused(true)
      setReason(request.error)
    }
  }
  const errorId = useId()
  const link = request.link === true
  const checking = request.checking === true
  const blocked = password.length === 0 || jumping || checking || refused
  const submit = (): void => {
    if (!blocked) onResolve(password)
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
        readOnly={checking}
        invalid={refused}
        aria-describedby={refused ? errorId : undefined}
        onChange={(value) => {
          setPassword(value)
          setRefused(false)
        }}
      />
      {/* Always laid out, so the reason grows in and shrinks away. The field's description; the
          announcement is the live region below, there from the start so each refusal is read. */}
      <div className={styles.error} data-shown={refused || undefined} aria-hidden="true">
        <div className={styles.errorBody}>
          <FieldError id={errorId} surface="explorer">
            {reason}
          </FieldError>
        </div>
      </div>
      <div role="alert" className={styles.announce}>
        {refused ? reason : null}
      </div>
      <div className={styles.actions}>
        {link ? (
          first != null && <JumpButton jump={first} onJump={jump} busy={jumping} />
        ) : (
          <Button appearance="hud" variant="ghost" type="button" className={styles.cancel} onClick={() => onResolve(null)}>
            Cancel
          </Button>
        )}
        <Button appearance="hud" variant="primary" type="submit" disabled={blocked}>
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

export interface WorldPasswordDialogHandle {
  /** The owner closing the prompt (a newer travel's prompt, or the engine withdrawing it): no answer. */
  close: () => void
  /** The same prompt again: its answer being checked, or the engine re-asking with the reason. */
  update: (request: WorldPasswordPrompt) => void
}

/** Open a world password prompt as a popup. Escape / scrim-click give up (the travel is refused),
 *  except on a link's prompt, which blocks. Enter answers and keeps the card: the engine checks the
 *  answer, and a refusal comes back through `update`. Gives up at most once, and nothing is answered
 *  once it has, or once the owner closed it through the handle. */
export function openWorldPasswordDialog(
  request: WorldPasswordPrompt,
  resolve: (password: string | null) => void,
  jumps: LinkJump[] = [],
  onJump?: (to: LinkJump) => void
): WorldPasswordDialogHandle {
  let settled = false
  const done = (password: string | null): void => {
    if (settled) return
    if (password == null) settled = true
    resolve(password)
  }
  let current = request
  const listeners = new Set<() => void>()
  const subscribe = (cb: () => void): (() => void) => {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }
  const Current = (): React.JSX.Element => {
    const live = useSyncExternalStore(subscribe, () => current)
    return (
      <WorldPasswordDialog
        request={live}
        dialog={dialog}
        jumps={jumps}
        onJump={onJump}
        onResolve={(password) => {
          done(password)
          if (password == null) leave()
        }}
      />
    )
  }
  const dialog = ++nextDialog
  // Escape and the scrim give up at once; the card leaves first, then the popup goes
  const giveUp = (): false => {
    done(null)
    leave()
    return false
  }
  const options = request.link === true ? BLOCKING : { onClose: () => done(null), confirmClose: giveUp }
  const close = openPopup(() => <Current />, options)
  const leave = exiting(dialog, close)
  return {
    close: () => {
      settled = true
      leave()
    },
    update: (next) => {
      if (next === current) return
      current = next
      listeners.forEach((cb) => cb())
    }
  }
}

/** The card for the session's prompt: opened for each fresh ask, and updated in place while its
 *  answer is checked and when the engine re-asks with the reason. */
export function useWorldPasswordCard(
  prompt: WorldPasswordPrompt | null,
  resolve: (password: string | null) => void,
  jumps: LinkJump[],
  onJump: (to: LinkJump) => void
): void {
  const card = useRef<WorldPasswordDialogHandle | null>(null)
  const key = prompt == null ? null : `${prompt.ask ?? 0}:${prompt.link === true}:${prompt.world}`
  useEffect(() => {
    if (prompt == null) return
    const open = openWorldPasswordDialog(prompt, resolve, jumps, onJump)
    card.current = open
    return () => {
      card.current = null
      open.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one card per ask
  }, [key])
  useEffect(() => {
    if (prompt != null) card.current?.update(prompt)
  }, [prompt])
}

/** Open a link's refusal as a blocking popup; returns the close handle. Nothing opens without a
 *  jump to offer. */
export function openWorldDeniedDialog(denial: WorldAccessDeniedMessage, jumps: LinkJump[], onJump: (to: LinkJump) => void): () => void {
  const [jump] = jumps
  if (jump == null) return () => {}
  const dialog = ++nextDialog
  return exiting(dialog, openPopup(() => <WorldDeniedDialog denial={denial} jump={jump} onJump={onJump} dialog={dialog} />, BLOCKING))
}
