// The hero of the web Shop's NAMEs page (DCL-ONE Figma names-hero): the visitor's avatar under a nametag that
// mirrors the NAME as it is typed (nametag-preview), and beside it the title, the subtitle and the NAME field with
// its CLAIM NAME button (name-claim-input). What the NAME is (available, taken…), its price and what CLAIM NAME
// does come in as props; the page checks the NAME.

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import { Button } from '../../../components/Button/Button'
import atIcon from '../assets/names/web/claim-at.svg'
import creditsIcon from '../assets/names/web/claim-credits.svg'
import verifiedIcon from '../assets/names/web/nametag-verified.svg'
import defaultAvatar from '../assets/names/web/default-avatar-body.webp'
import styles from './ShopNamesHero.module.css'

/** What the nametag reads while no NAME is typed. */
export const SHOP_NAMETAG_PLACEHOLDER = 'YourName'

export type ShopNamesHeroProps = {
  title?: string
  subtitle?: string
  /** The visitor's full-body render; without it (signed out, or no snapshot) Decentraland's default avatar. */
  avatar?: string
  /** The typed NAME, already cleaned. */
  value: string
  onChange: (value: string) => void
  /** Cleans what was typed or pasted into what a NAME may hold. */
  clean?: (raw: string) => string
  /** The most characters a NAME has: the field stops there and the counter counts to it. */
  maxLength: number
  /** The NAME's price in whole Credits, once known. */
  price?: number | null
  /** Whether CLAIM NAME acts: an available NAME the visitor can pay for. */
  canClaim: boolean
  onClaim: () => void
  /** CLAIM NAME's accessible name, e.g. "Claim name for 100 Credits". */
  claimLabel?: string
  /** A NAME that can't be claimed (taken, not allowed): the field takes the error ring and the counter turns red. */
  invalid?: boolean
  /** The line under the field: why the NAME can't be claimed, or that it is being checked. */
  message?: ReactNode
  /** Read by assistive technology only, e.g. "nayeli is available!". */
  announcement?: ReactNode
  /** The NAME field's accessible name. */
  inputLabel?: string
}

export function ShopNamesHero({
  title = 'Get your unique NAME!',
  subtitle = 'Activate the full potential of Decentraland citizenship with a unique NAME & your own World!',
  avatar,
  value,
  onChange,
  clean = (raw) => raw,
  maxLength,
  price = null,
  canClaim,
  onClaim,
  claimLabel,
  invalid = false,
  message,
  announcement,
  inputLabel = 'Search for a NAME'
}: ShopNamesHeroProps) {
  const titleId = useId()
  const messageId = useId()
  const [focused, setFocused] = useState(false)
  const [brokenAvatar, setBrokenAvatar] = useState<string | null>(null)
  const body = avatar && brokenAvatar !== avatar ? avatar : defaultAvatar
  return (
    <section className={styles.hero} aria-labelledby={titleId} data-testid="names-hero">
      <div className={styles.avatar}>
        <ShopNametagPreview name={value} typing={focused} />
        <div className={styles.crop}>
          <img
            className={styles.body}
            src={body}
            alt=""
            onError={body === avatar ? () => setBrokenAvatar(avatar) : undefined}
          />
        </div>
      </div>
      <div className={styles.content}>
        <div className={styles.text}>
          <h1 id={titleId} className={styles.title}>
            {title}
          </h1>
          <p className={styles.subtitle}>{subtitle}</p>
        </div>
        <form
          className={styles.claim}
          role="search"
          aria-label="Claim a NAME"
          onSubmit={(e) => {
            e.preventDefault()
            if (canClaim) onClaim()
          }}
        >
          <div className={styles.row}>
            <NameField
              value={value}
              onChange={onChange}
              clean={clean}
              maxLength={maxLength}
              invalid={invalid}
              label={inputLabel}
              describedBy={messageId}
              onFocusChange={setFocused}
            />
            <Button type="submit" size="lg" disabled={!canClaim} aria-label={claimLabel} data-testid="names-claim">
              Claim NAME
              {price !== null ? (
                <span className={styles.price}>
                  <img src={creditsIcon} alt="" width={16} height={16} />
                  {price.toLocaleString('en-US')}
                </span>
              ) : null}
            </Button>
          </div>
          <div className={styles.helper} id={messageId}>
            <span className={styles.counter} data-invalid={invalid || undefined} aria-hidden="true">
              {value.length}/{maxLength}
            </span>
            {message != null ? (
              <div className={styles.message} role="status">
                {message}
              </div>
            ) : null}
          </div>
          <span className={styles.sr} role="status" aria-live="polite">
            {announcement}
          </span>
        </form>
      </div>
    </section>
  )
}

/**
 * name-claim-input's field (input-white): the @, the NAME and ".dcl.eth" right after it on Neutrals/Snow, in a 3px
 * White 60 ring while it is typed in (1px on hover, the error colour for a NAME that can't be claimed).
 */
function NameField({
  value,
  onChange,
  clean,
  maxLength,
  invalid,
  label,
  describedBy,
  onFocusChange
}: {
  value: string
  onChange: (value: string) => void
  clean: (raw: string) => string
  maxLength: number
  invalid: boolean
  label: string
  describedBy: string
  onFocusChange: (focused: boolean) => void
}) {
  const sizer = useRef<HTMLSpanElement>(null)
  const [width, setWidth] = useState<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (sizer.current) setWidth(sizer.current.getBoundingClientRect().width || undefined)
  }, [value])
  return (
    <label className={styles.outline} data-invalid={invalid || undefined}>
      <span className={styles.field}>
        <img className={styles.at} src={atIcon} alt="" width={20} height={20} />
        <span className={styles.value}>
          <input
            className={styles.input}
            value={value}
            onChange={(e) => onChange(clean(e.target.value).slice(0, maxLength))}
            onFocus={() => onFocusChange(true)}
            onBlur={() => onFocusChange(false)}
            placeholder={SHOP_NAMETAG_PLACEHOLDER}
            aria-label={label}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxLength}
            style={{ width: width ? `${Math.ceil(width) + 2}px` : undefined }}
          />
          <span ref={sizer} className={styles.sizer} aria-hidden="true">
            {value || SHOP_NAMETAG_PLACEHOLDER}
          </span>
          <span className={styles.suffix} aria-hidden="true">
            .dcl.eth
          </span>
        </span>
      </span>
    </label>
  )
}

export type ShopNametagPreviewProps = {
  /** The NAME as typed; empty shows the placeholder. */
  name: string
  /** Draws the cursor after the NAME, while it is being typed. */
  typing?: boolean
  verified?: boolean
}

/**
 * nametag-preview (size lg): the NAME over the avatar as it will read once claimed, in the nametag's cyan, with the
 * verified badge. Empty, it reads the placeholder in text/secondary.
 */
export function ShopNametagPreview({ name, typing = false, verified = true }: ShopNametagPreviewProps) {
  return (
    <span className={styles.nametag} data-testid="names-nametag" aria-hidden="true">
      <span className={styles.nametagText}>
        <span className={styles.nametagName} data-empty={!name || undefined}>
          {name || SHOP_NAMETAG_PLACEHOLDER}
        </span>
        {typing && name ? <span className={styles.nametagCursor} /> : null}
      </span>
      {verified ? <img className={styles.verified} src={verifiedIcon} alt="" width={20} height={20} /> : null}
    </span>
  )
}
