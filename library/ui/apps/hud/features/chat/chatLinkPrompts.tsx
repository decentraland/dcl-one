// The confirmations before a chat link changes the realm, leaves the HUD or moves the player. Their texts and
// fields are unity-explorer's ChangeRealmPrompt, ExternalUrlPrompt and TeleportPrompt; their look is the design
// system's Explorer modal. The popup layer draws the scrim, scales the card with the HUD, traps the focus and
// cancels on Escape.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { DEFAULT_REALM, isNativeHud } from '@hud-host'
import { fetchPlaceAt, isEmptyPlace } from '@explorer-core/features/map/mapApi'
import { Button, Spinner } from '@dcl/one-ui'
import { openPopup, showToast } from '../../design'
import type { OpenExternalUrl } from '../gallery/reelActions'
import defaultPlace from '../../assets/map/panel/default-place.png'
import check from '../../assets/startup/check-orange.png'
import styles from './chatLinkPrompts.module.css'

/** Opens `render` as a prompt; resolves true when it confirms, false when it is cancelled or dismissed. */
function ask(render: (answer: (ok: boolean) => void) => ReactNode): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    const close = openPopup(
      () =>
        render((ok) => {
          settle(ok)
          close()
        }),
      // Unity's scrim blocks the world without being a button: only the buttons and Escape answer.
      { className: styles.backdrop, backdropClickCloses: false, onClose: () => settle(false) }
    )
  })
}

/** TextMeshPro's auto size: the largest whole size from `max` down to `min` at which the text fits its box.
 *  Text that overflows even at `min` is marked `data-overflow`, for its ellipsis. */
function useAutoSize<T extends HTMLElement>(text: string, min: number, max: number) {
  const ref = useRef<T>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (el == null) return
    const overflows = (): boolean => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth
    delete el.dataset.overflow
    let size = max
    el.style.fontSize = `${size}px`
    while (size > min && overflows()) {
      size -= 1
      el.style.fontSize = `${size}px`
    }
    if (overflows()) el.dataset.overflow = ''
  }, [text, min, max])
  return ref
}

/** The two actions: the design system's dark secondary and primary buttons, 48px and of one width. */
function Actions({ confirm, onCancel, onConfirm }: { confirm: string; onCancel: () => void; onConfirm: () => void }): React.JSX.Element {
  return (
    <div className={styles.actions}>
      <Button variant="secondaryDark" size="lg" viewport="desktop" className={styles.cancel} onClick={onCancel}>
        Cancel
      </Button>
      <Button variant="primary" size="lg" viewport="desktop" className={styles.confirm} onClick={onConfirm}>
        {confirm}
      </Button>
    </div>
  )
}

// ---- ChangeRealmPrompt ----

const DEFAULT_REALM_MESSAGE = 'Are you sure you want to enter this World?'

/** The destination shown: a URL realm's authority, past any userinfo and without its path; a world name or
 *  realm alias unchanged (unity-explorer's `DestinationHostFor`). */
export function destinationHostFor(realm: string): string {
  const schemeIdx = realm.indexOf('://')
  if (schemeIdx < 0) return realm
  let start = schemeIdx + 3
  let end = start
  while (end < realm.length && !'/?#'.includes(realm[end])) {
    if (realm[end] === '@') start = end + 1
    end++
  }
  return end > start ? realm.slice(start, end) : realm
}

function ChangeRealmPrompt({ message, realm, answer }: { message: string; realm: string; answer: (ok: boolean) => void }): React.JSX.Element {
  const destination = destinationHostFor(realm)
  const realmRef = useAutoSize<HTMLParagraphElement>(destination, 10, 18)
  return (
    <div className={styles.card} role="dialog" aria-modal="true" aria-label={message} onClick={(e) => e.stopPropagation()}>
      <h2 className={styles.title}>{message}</h2>
      <p ref={realmRef} className={styles.realm}>
        {destination}
      </p>
      <Actions confirm="Continue" onCancel={() => answer(false)} onConfirm={() => answer(true)} />
    </div>
  )
}

/** Asks before changing the realm to `realm` (a world name or a realm URL). `message` replaces the default
 *  question, as a scene's own message does in Unity. */
export async function confirmChangeRealm(realm: string, onConfirm: () => void, message = ''): Promise<void> {
  const text = message === '' ? DEFAULT_REALM_MESSAGE : message
  if (await ask((answer) => <ChangeRealmPrompt message={text} realm={realm} answer={answer} />)) onConfirm()
}

// ---- ExternalUrlPrompt ----

/** The hosts the player chose to always allow this session, by scheme and host (Unity's trust cache). A URL
 *  without a host is never trusted. */
const trustedLinks = new Set<string>()
const trustKey = (url: URL): string | null => (url.hostname === '' ? null : `${url.protocol}|${url.host}`)

/** Forgets the hosts trusted this session. */
export function resetTrustedLinks(): void {
  trustedLinks.clear()
}

const LINK_TITLE = 'Are you sure you want to follow this link?'

function ExternalUrlPrompt({ url, answer }: { url: URL; answer: (ok: boolean, trust: boolean) => void }): React.JSX.Element {
  const [trust, setTrust] = useState(false)
  const urlRef = useAutoSize<HTMLParagraphElement>(url.href, 14, 16)
  return (
    <div className={styles.card} role="dialog" aria-modal="true" aria-label={LINK_TITLE} onClick={(e) => e.stopPropagation()}>
      <div className={styles.header}>
        <h2 className={styles.title}>{LINK_TITLE}</h2>
        {/* The parsed host, past any userinfo and in punycode, named before the link. */}
        <p className={styles.host}>{url.host}</p>
      </div>
      <div className={styles.body}>
        <p className={styles.description}>Continuing will open the link in your browser. Make sure it&apos;s a website you trust before proceeding.</p>
        {url.protocol !== 'https:' && <p className={styles.insecure}>Not a secure (https) link</p>}
        {/* The parsed URL: its path and query percent-encode bidi controls. */}
        <p ref={urlRef} className={styles.url} dir="ltr">
          {url.href}
        </p>
      </div>
      <Actions confirm="Continue" onCancel={() => answer(false, false)} onConfirm={() => answer(true, trust)} />
      <label className={styles.trust}>
        <input className={styles.trustInput} type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
        <span className={styles.trustBox} aria-hidden="true">
          {trust && <img src={check} alt="" draggable={false} />}
        </span>
        <span className={styles.trustLabel}>Always allow links from this domain</span>
      </label>
    </div>
  )
}

/** Asks before opening `url`, then opens the parsed URL that was shown. The native HUD has no tabs, so the
 *  engine opens it there, and only `https:`; the web opens `http:` and `https:`. A host the player chose to
 *  always allow opens without asking again this session; the scheme checks still run first. */
export async function confirmOpenLink(url: string, openExternal: OpenExternalUrl): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    showToast("This link can't be opened", { tone: 'error' })
    return
  }
  const native = isNativeHud()
  if (parsed.protocol !== 'https:' && (native || parsed.protocol !== 'http:')) {
    showToast(native ? 'Only https links can be opened' : 'Only http and https links can be opened', { tone: 'error' })
    return
  }
  const key = trustKey(parsed)
  if (key == null || !trustedLinks.has(key)) {
    let trust = false
    const ok = await ask((answer) => (
      <ExternalUrlPrompt
        url={parsed}
        answer={(yes, always) => {
          trust = always
          answer(yes)
        }}
      />
    ))
    if (!ok) return
    if (trust && key != null) trustedLinks.add(key)
  }
  if (!native) {
    window.open(parsed.href, '_blank', 'noopener,noreferrer')
    return
  }
  const opened = await openExternal(parsed.href).catch(() => false)
  if (!opened) showToast("Couldn't open this link", { tone: 'error' })
}

// ---- TeleportPrompt ----

/** What the card shows of the parcel's place: its name, creator and picture, or Unity's empty parcel. */
interface PlaceInfo {
  name: string
  creator: string
  image: string
}

const EMPTY_PARCEL: PlaceInfo = { name: 'Empty parcel', creator: 'Unknown', image: '' }

/** Unity waits this long, the card loading, before it asks the places API. */
const PLACE_LOOKUP_DELAY_MS = 300

function TeleportPrompt({ x, y, realm, answer }: { x: number; y: number; realm: string | null; answer: (ok: boolean) => void }): React.JSX.Element {
  const [info, setInfo] = useState<PlaceInfo | null>(null)
  const [imageFailed, setImageFailed] = useState(false)
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      const lookup = realm == null ? Promise.resolve(null) : fetchPlaceAt({ x, y }, realm === DEFAULT_REALM ? undefined : realm)
      lookup
        .catch(() => null)
        .then((place) => {
          if (!live) return
          setInfo(place == null || isEmptyPlace(place) ? EMPTY_PARCEL : { name: place.title, creator: place.contact_name ?? '', image: place.image ?? '' })
        })
    }, PLACE_LOOKUP_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [x, y, realm])
  const image = info == null || info.image === '' || imageFailed ? defaultPlace : info.image
  return (
    <div className={`${styles.card} ${styles.teleportCard}`} role="dialog" aria-modal="true" aria-label="Jump to this location?" onClick={(e) => e.stopPropagation()}>
      <div className={styles.teleportImage}>
        <img src={image} alt="" draggable={false} onError={() => setImageFailed(true)} />
        <span className={styles.teleportShade} aria-hidden="true" />
        {info == null && <Spinner className={styles.teleportSpinner} variant="chase" size={60} label="Loading place" />}
      </div>
      <div className={styles.teleportBody}>
        {info == null ? (
          <p className={styles.teleportLoading}>Loading...</p>
        ) : (
          <>
            <div className={styles.teleportPlace}>
              <h2 className={styles.teleportName}>{info.name}</h2>
              <p className={styles.teleportCreator}>
                created by <b>{info.creator}</b>
              </p>
            </div>
            <Actions confirm="Jump in" onCancel={() => answer(false)} onConfirm={() => answer(true)} />
          </>
        )}
      </div>
    </div>
  )
}

/** Asks before teleporting to parcel `x,y` of the current realm (`realm`, null when it has no name). */
export async function confirmTeleport(x: number, y: number, realm: string | null, teleport: (x: number, y: number) => void): Promise<void> {
  if (await ask((answer) => <TeleportPrompt x={x} y={y} realm={realm} answer={answer} />)) teleport(x, y)
}
