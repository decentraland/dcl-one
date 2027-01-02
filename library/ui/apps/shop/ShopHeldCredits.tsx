import { useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from 'react'

import styles from './ShopHeldCredits.module.css'

type CreditsNoteProps = {
  label: string
  /** The chip's amount. */
  children: ReactNode
  /** What the chip explains while it is pointed at or focused. */
  note: ReactNode
  testId: string
}

type ShopHeldCreditsProps = {
  credits: number
  purchaseCount: number
  releasesAtSeconds: number | null
  /** The wallet owes credits too, so there is something it has to do. */
  owing?: boolean
  now?: number
  children: ReactNode
}

function formatRemaining(seconds: number): string {
  const safe = Math.max(0, seconds)
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`
}

/** Moves the note in from the screen's left edge, wherever its chip stands. */
function keepOnScreen(note: HTMLElement | null) {
  if (note) note.style.translate = `${Math.max(0, 16 - note.getBoundingClientRect().left)}px`
}

function CreditsNote({ label, children, note, testId }: CreditsNoteProps) {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  const hideUnlessInside = (e: FocusEvent<HTMLElement>) => {
    if (!rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false)
  }

  return (
    <div
      className={styles.root}
      ref={rootRef}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      data-testid={testId}
    >
      <button
        type="button"
        className={styles.trigger}
        aria-describedby={open ? panelId : undefined}
        onFocus={() => setOpen(true)}
        onBlur={hideUnlessInside}
      >
        {children} <span>{label}</span>
      </button>
      {open ? (
        <div className={styles.panel} id={panelId} role="tooltip" ref={keepOnScreen}>
          {note}
        </div>
      ) : null}
    </div>
  )
}

export function ShopHeldCredits({
  credits,
  purchaseCount,
  releasesAtSeconds: releasesAt,
  owing = false,
  now: fixedNow,
  children
}: ShopHeldCreditsProps) {
  const [liveNow, setLiveNow] = useState(() => Math.floor(Date.now() / 1000))
  const now = fixedNow === undefined ? liveNow : Math.floor(fixedNow / 1000)
  const remaining = releasesAt === null ? 0 : releasesAt - now
  const unknown = releasesAt === null || remaining <= 0

  useEffect(() => {
    if (fixedNow !== undefined || releasesAt === null || credits <= 0) return
    const update = () => setLiveNow(Math.floor(Date.now() / 1000))
    update()
    const id = setInterval(update, 1000)
    return () => clearInterval(id)
  }, [credits, releasesAt, fixedNow])

  if (credits <= 0) return null
  return (
    <CreditsNote
      label="on hold"
      testId="held-credits"
      note={
        <>
          <p className={styles.title}>
            {credits} {credits === 1 ? 'Credit is' : 'Credits are'} on hold
          </p>
          <p>
            {purchaseCount <= 1
              ? 'A purchase is still being confirmed.'
              : `${purchaseCount} purchases are still being confirmed.`}{' '}
            {unknown ? (
              <span data-testid="held-credits-unknown">
                They come back once the network confirms it; we can't say exactly when.
              </span>
            ) : (
              <span>
                Back in <b data-testid="held-credits-countdown">{formatRemaining(remaining)}</b>
              </span>
            )}
          </p>
          {owing ? null : (
            <p className={styles.caveat}>Nothing is lost and there is nothing you need to do.</p>
          )}
        </>
      }
    >
      {children}
    </CreditsNote>
  )
}

/** Credits already used that the balance does not cover: what the wallet has to add before it can spend again. */
export function ShopOwedCredits({ credits, children }: { credits: number; children: ReactNode }) {
  if (credits <= 0) return null
  return (
    <CreditsNote
      label="owed"
      testId="owed-credits"
      note={
        <>
          <p className={styles.title}>
            {credits} {credits === 1 ? 'Credit is' : 'Credits are'} owed
          </p>
          <p>
            You used more Credits than your balance covers. Add {credits} more: until then you can't spend any.
          </p>
        </>
      }
    >
      {children}
    </CreditsNote>
  )
}
