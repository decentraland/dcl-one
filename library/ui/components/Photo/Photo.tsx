import { useEffect, useRef, useState, type CSSProperties, type MouseEventHandler } from 'react'
import { GeneralImage, GeneralLock, GeneralMenu } from '../../foundations/icons'
import { Checkbox } from '../Checkbox/Checkbox'
import { Skeleton } from '../Skeleton/Skeleton'
import styles from './Photo.module.css'

export type PhotoProps = {
  /** Omit while the photo itself is pending. */
  src?: string
  label: string
  loading?: 'eager' | 'lazy'
  privateLabel?: string
  className?: string
  style?: CSSProperties
  /**
   * `hud` is the Explorer HUD's tile, Figma's photo-entry: the photo fills its frame, and pointer hover, keyboard
   * focus or an open menu draw a 3px Cerise outline over its edge and show the options trigger on a darker square.
   */
  appearance?: 'default' | 'hud'
  /** Keep the outline that hover gives, for a photo picked in a selection. */
  selected?: boolean
  /** Viewer activation stays with the host. */
  onOpen?: () => void
  /** Disable viewer activation until the image has loaded. */
  waitForImage?: boolean
  menu?: {
    label: string
    expanded?: boolean
    onClick: MouseEventHandler<HTMLButtonElement>
  }
  /**
   * A checkbox in the top-left corner that picks the photo for a selection (Figma photo-entry, context gallery). With
   * `shown` (select mode) it is always drawn; otherwise it shows with the hover outline, as the menu trigger does. A
   * picked photo is dimmed and keeps its outline. While `shown`, the photo itself leaves the tab order and the
   * accessibility tree: pressing it with a pointer still reaches `onOpen`, and the checkbox is the control.
   */
  pick?: {
    label: string
    checked: boolean
    onChange: (checked: boolean) => void
    shown?: boolean
  }
}

/** A photo thumbnail with an optional photo viewer and a separate options trigger. */
export function Photo({ src, ...props }: PhotoProps) {
  return <PhotoContent key={src} src={src} {...props} />
}

function PhotoContent({
  src,
  label,
  loading,
  privateLabel,
  className,
  style,
  appearance = 'default',
  selected,
  onOpen,
  waitForImage,
  menu,
  pick
}: PhotoProps) {
  const imageRef = useRef<HTMLImageElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const accessibleName = privateLabel ? `${label}, ${privateLabel}` : label
  const ready = status === 'ready'
  const hud = appearance === 'hud'

  useEffect(() => {
    const image = imageRef.current
    // A photo can load or fail before the hydrated image sees the event.
    if (src && image?.complete) setStatus(image.naturalWidth > 0 ? 'ready' : 'error')
  }, [src])

  const image = (
    <>
      {status === 'loading' && <Skeleton tone={hud ? 'band' : 'brand'} className={styles.skeleton} />}
      {status === 'error' ? (
        <span className={styles.fallback} aria-hidden="true">
          <GeneralImage size={40} />
        </span>
      ) : src ? (
        <img
          ref={imageRef}
          className={styles.image}
          src={src}
          alt=""
          loading={loading}
          draggable={false}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('error')}
        />
      ) : null}
    </>
  )

  return (
    <div
      className={[
        styles.root,
        ready && styles.ready,
        menu?.expanded && styles.menuOpen,
        (selected || pick?.checked) && styles.selected,
        pick?.checked && styles.picked,
        pick?.shown && styles.picking,
        className
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
      data-appearance={hud ? 'hud' : undefined}
      aria-busy={status === 'loading'}
    >
      <div className={styles.media}>
        {onOpen ? (
          <button
            type="button"
            className={styles.open}
            aria-label={accessibleName}
            disabled={!src || (waitForImage && !ready)}
            // While picking, the photo is a pointer shortcut to its checkbox, which is the control assistive tech gets.
            tabIndex={pick?.shown ? -1 : undefined}
            aria-hidden={pick?.shown ? true : undefined}
            onClick={onOpen}
          >
            {image}
          </button>
        ) : (
          <div role="img" aria-label={accessibleName} className={styles.open}>
            {image}
          </div>
        )}
        {pick?.checked && <span className={styles.pickedPlate} aria-hidden="true" />}
        {pick && (
          <Checkbox
            className={styles.pick}
            variant="filled"
            size="lg"
            aria-label={pick.label}
            checked={pick.checked}
            onCheckedChange={pick.onChange}
          />
        )}
        {privateLabel && (
          <span className={styles.privateBadge} aria-hidden="true">
            <GeneralLock size={16} />
          </span>
        )}
        {ready && menu && (
          <button
            type="button"
            className={styles.menu}
            aria-label={menu.label}
            aria-haspopup="menu"
            aria-expanded={menu.expanded ?? false}
            onClick={menu.onClick}
          >
            <GeneralMenu size={22} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  )
}
