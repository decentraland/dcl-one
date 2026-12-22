// from: shop@2d3bf62:app/src/components/LivePromo/LivePromo.tsx, app/src/components/LivePromo/LivePromo.styles.ts;
//       shop@32377959:app/src/components/LivePromo/LivePromo.tsx (the preview iframe, muted and looping; mounted only
//       while on screen) and app/src/hooks/usePreviewActive.ts

import {
  useState,
  type ComponentType,
  type AnchorHTMLAttributes,
  type Ref,
  type ReactNode
} from 'react'
import PreviewFrame, { UNITY_LOAD_TIMEOUT_MS, type PreviewFrameOptions } from './PreviewFrame'
import styles from './LivePromo.module.css'

// Upstream's close-up framing, passed as the preview's own zoom so it survives the camera framing the avatar again as
// its items stream in. Its wheel range is widened to match; the tile takes no pointer input, so it only sets the range.
const ZOOM = 100
const WHEEL_ZOOM = 2.5

/**
 * The tile's avatar: the Bevy avatar preview in marketplace mode, a default body in the promo's items doing
 * PreviewEmote.FASHION (an emote item among the urns, listed first, plays instead). The tile never falls back to Unity:
 * where Bevy fails it keeps its picture. The urns are mainnet's, so the iframe reads mainnet's peer and marketplace
 * whatever the Shop's environment (previewBase).
 */
function previewOptions(urns: string[]): PreviewFrameOptions {
  return {
    urns,
    profile: 'default',
    type: 'avatar',
    emote: 'fashion',
    zoom: ZOOM,
    wheelZoom: WHEEL_ZOOM,
    disableBackground: true,
    bevy: true,
    unityMode: 'marketplace'
  }
}

export type LivePromoProps = {
  Link: ComponentType<
    AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; ref?: Ref<HTMLAnchorElement> }
  >
  backdrop: ReactNode
  linkRef: Ref<HTMLAnchorElement>
  onScreen: boolean
  allowed: boolean
  to: string
  urns: string[]
  title: string
  cta: string
  ariaLabel: string
  /** The picture until the avatar draws, or for good: the figure alone, since the card writes the title and the button. */
  fallback: string
  fallbackAlt: string
  testId?: string
}

export function LivePromo({
  Link,
  backdrop,
  linkRef,
  onScreen,
  allowed,
  to,
  urns,
  title,
  cta,
  ariaLabel,
  fallback,
  fallbackAlt,
  testId
}: LivePromoProps) {
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  const live = allowed && !failed
  // The iframe lives only while the tile is on screen: off screen its render loop runs at full speed for nobody. A hidden
  // tab keeps it, since the browser all but stops its frames there.
  const mounted = live && onScreen
  // A new iframe has drawn nothing: back on screen, the picture stays until it has.
  if (!mounted && ready) setReady(false)
  const show = mounted && ready

  return (
    <Link
      ref={linkRef}
      className={styles.root}
      to={to}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      <span className={styles.card}>
        {/* The fitting room's animated backdrop under the avatar, as upstream's tile draws it: only while the tile is
            on screen, with larger drifting tiles (tiling 1, against the fitting room's 1.66) for the smaller card. */}
        {mounted ? backdrop : null}
        <img
          className={styles.fallback}
          src={fallback}
          alt={fallbackAlt}
          data-hidden={show || undefined}
          decoding="async"
        />
        {/* The same in both states, over the picture and the avatar's backdrop alike: only the figure changes. */}
        <span className={styles.inner}>
          <span className={styles.title}>{title}</span>
          <span className={styles.cta}>{cta}</span>
        </span>
      </span>
      {mounted ? (
        <span className={styles.avatar} data-ready={show || undefined} aria-hidden>
          <PreviewFrame
            options={previewOptions(urns)}
            ambient
            loadTimeoutMs={UNITY_LOAD_TIMEOUT_MS}
            onLoad={() => setReady(true)}
            // A fresh iframe has drawn nothing yet (Bevy booting again): the picture covers it until it has.
            onReplaced={() => setReady(false)}
            onError={() => {
              setReady(false)
              setFailed(true)
            }}
          />
        </span>
      ) : null}
    </Link>
  )
}
