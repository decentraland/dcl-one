// World password prompt — a password-protected world the player is travelling to. The engine
// holds the travel until this is answered (ipfs::world_access): the password goes back as a
// worldPasswordResolve, and a refused one comes back as a fresh prompt with the reason, shown on
// the field of the same card: the player retries in place. Design's World access modal (the
// Explorer modal with an illustration). A link's world has nowhere to go back to: its prompt, and
// its refusal (WorldDeniedDialog), block until the player enters or jumps elsewhere.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { openPopup } from '../../design'
import type { WorldAccessDeniedMessage } from '@explorer-core/engine/protocol'
import type { WorldPasswordPrompt } from '../session/useEngineSession'
import { LINK_JUMP_LABEL, type LinkJump } from './linkJumps'
import passwordArt from '../../assets/world-access/password.png'
import invitationArt from '../../assets/world-access/invitation.png'
import styles from './WorldPasswordDialog.module.css'
import { Button, FieldError, InputExplorerNames } from '@dcl/one-ui'

/** The modal's 60px illustration, cropped as Design places it. */
function Illustration({ kind }: { kind: 'password' | 'invitation' }): React.JSX.Element {
  return (
    <span className={`${styles.illustration} ${styles[kind]}`} aria-hidden="true">
      <span>
        <img src={kind === 'password' ? passwordArt : invitationArt} alt="" />
      </span>
    </span>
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

/** A row of jumps, equal widths: the last is the main one when `lastIsMain`. */
function JumpRow({
  jumps,
  onJump,
  busy,
  lastIsMain = false,
  focusMain = false
}: {
  jumps: LinkJump[]
  onJump: (to: LinkJump) => void
  busy: boolean
  lastIsMain?: boolean
  /** The popup layer's focus trap lands on the main jump when the card opens. */
  focusMain?: boolean
}): React.JSX.Element {
  return (
    <div className={styles.row}>
      {jumps.map((jump, i) => {
        const main = lastIsMain && i === jumps.length - 1
        return (
          <Button
            key={jump}
            variant={main ? 'primary' : 'dark'}
            size="lg"
            type="button"
            data-autofocus={(focusMain && main) || undefined}
            disabled={busy}
            onClick={() => onJump(jump)}
          >
            {LINK_JUMP_LABEL[jump]}
          </Button>
        )
      })}
    </div>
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
  /** A link's prompt: these replace Cancel, in a row under Continue. */
  jumps?: LinkJump[]
  onJump?: (to: LinkJump) => void
}): React.JSX.Element {
  const [password, setPassword] = useState('')
  // a jump is under way: the engine withdraws this prompt once the travel supersedes it
  const [jumping, setJumping] = useState(false)
  // The refusal the field shows: each re-ask is a new request, and editing the value clears it.
  // Until then Continue stays off, so the refused value is not sent again unchanged.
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
  const continueButton = (
    <Button variant="primary" size="lg" type="submit" disabled={blocked}>
      Continue
    </Button>
  )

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
      <header className={styles.header}>
        <Illustration kind="password" />
        <h2 className={styles.title}>
          {/* a long name wraps before the phrase, never inside it */}
          {request.world} <span className={styles.phrase}>is password-protected.</span>
        </h2>
      </header>
      <div className={styles.entry}>
        {/* The field's visible title; the field's own label names it, so this one is not read twice. */}
        <span className={styles.label} aria-hidden="true">
          Password
        </span>
        <InputExplorerNames
          className={styles.field}
          label="Password"
          type="password"
          allowPasswordReveal
          placeholder="Enter your password"
          // the popup layer's focus trap lands here when the card opens
          data-autofocus
          autoComplete="off"
          value={password}
          readOnly={checking}
          aria-invalid={refused || undefined}
          aria-describedby={refused ? errorId : undefined}
          onChange={(e) => {
            setPassword(e.target.value)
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
      </div>
      <div role="alert" className={styles.announce}>
        {refused ? reason : null}
      </div>
      {link ? (
        <div className={styles.actions}>
          {continueButton}
          {jumps.length > 0 ? <JumpRow jumps={jumps} onJump={jump} busy={jumping} /> : null}
        </div>
      ) : (
        <div className={`${styles.actions} ${styles.row}`}>
          <Button variant="dark" size="lg" type="button" onClick={() => onResolve(null)}>
            Cancel
          </Button>
          {continueButton}
        </div>
      )}
    </form>
  )
}

/** A link's world refused the player: its jumps, the last one the main action. */
export function WorldDeniedDialog({
  denial,
  jumps,
  onJump,
  dialog
}: {
  denial: WorldAccessDeniedMessage
  jumps: LinkJump[]
  onJump: (to: LinkJump) => void
  dialog?: number
}): React.JSX.Element {
  const [jumping, setJumping] = useState(false)
  const invite = denial.inviteOnly
  const titleId = useId()
  const reasonId = useId()
  return (
    <div
      className={styles.modal}
      data-world-access={dialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={invite ? undefined : reasonId}
      onClick={(e) => e.stopPropagation()}
    >
      <header className={styles.header}>
        <Illustration kind={invite ? 'invitation' : 'password'} />
        <h2 id={titleId} className={styles.title}>
          {invite ? (
            'You need an invitation to access this world.'
          ) : (
            <>
              {denial.world} <span className={styles.phrase}>couldn&apos;t be entered.</span>
            </>
          )}
        </h2>
      </header>
      {invite ? null : (
        <p id={reasonId} className={styles.description}>
          {denial.reason}
        </p>
      )}
      <div className={styles.actions}>
        <JumpRow
          jumps={jumps}
          busy={jumping}
          lastIsMain
          focusMain
          onJump={(to) => {
            setJumping(true)
            onJump(to)
          }}
        />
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
  if (jumps.length === 0) return () => {}
  const dialog = ++nextDialog
  return exiting(dialog, openPopup(() => <WorldDeniedDialog denial={denial} jumps={jumps} onJump={onJump} dialog={dialog} />, BLOCKING))
}
