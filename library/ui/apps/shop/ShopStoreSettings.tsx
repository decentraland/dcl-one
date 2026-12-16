// The web Shop's store settings: a creator's cover, description and links, drawn from the design system's fields
// (input-semi-transparent, textarea-semi-transparent, cover-uploader). The page that renders it reads the store,
// keeps the draft and saves it; this only draws them.

import { useId, type MouseEventHandler, type ReactNode } from 'react'
import { Button } from '../../components/Button/Button'
import { CoverUploader } from '../../components/CoverUploader/CoverUploader'
import { FieldError } from '../../components/InputField/InputField'
import { WebTextarea } from '../../components/InputField/InputFieldWebControls'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { Radio } from '../../components/Radio/Radio'
import { GeneralExternalLink, GeneralLeftArrow } from '../../foundations/icons/general'
import { SocialDiscord, SocialFacebook, SocialLink, SocialX } from '../../foundations/icons/social'
import styles from './ShopStoreSettings.module.css'

export type ShopStoreLinkType = 'website' | 'twitter' | 'discord' | 'facebook'

const LINK_ICON: Record<ShopStoreLinkType, typeof SocialLink> = {
  website: SocialLink,
  twitter: SocialX,
  discord: SocialDiscord,
  facebook: SocialFacebook
}

/** The settings page: its title, the way back, the store's public page, and the form or its loading state. */
export function ShopStoreSettingsPage({
  backHref,
  onBack,
  guestHref,
  children
}: {
  backHref: string
  /** The host's in-app navigation to `backHref`, for a click that should not reload the page. */
  onBack?: MouseEventHandler<HTMLAnchorElement>
  /** The creator's public store, opened in a new tab. */
  guestHref: string
  children: ReactNode
}) {
  return (
    <section className={styles.root} aria-label="Store settings">
      <div className={styles.card}>
        <div className={styles.inner}>
          <div className={styles.head}>
            <div className={styles.heading}>
              <Button
                iconOnly
                round={32}
                variant="text"
                href={backHref}
                onClick={onBack}
                aria-label="Back to your store"
                data-testid="store-settings-back"
              >
                <GeneralLeftArrow size={22} aria-hidden />
              </Button>
              <h1 className={styles.title}>Store settings</h1>
            </div>
            <Button
              variant="text"
              size="md"
              labelStyle="plain"
              href={guestHref}
              target="_blank"
              rel="noopener noreferrer"
              trailingIcon={<GeneralExternalLink size={20} aria-hidden />}
            >
              See store as guest
            </Button>
          </div>
          {children}
        </div>
      </div>
    </section>
  )
}

export type ShopStoreCover = {
  key: string
  url: string
  /** The tile's accessible name. */
  label: string
  selected: boolean
  /** A cover the creator uploaded, rather than one of the Shop's templates. */
  custom?: boolean
}

export type ShopStoreLinkField = {
  type: ShopStoreLinkType
  label: string
  /** What the creator types: the whole address for the website, the handle after `prefix` for the others. */
  value: string
  /** The start of the address the handle completes, shown under the label; none for the website. */
  prefix?: string
  placeholder?: string
  error?: string
}

/** The form: the covers to pick from, the description, the links, and Save. */
export function ShopStoreSettingsForm({
  covers,
  onPickCover,
  onUpload,
  coverError,
  description,
  onDescription,
  links,
  onLink,
  busy,
  canSave,
  onSave,
  status
}: {
  covers: ShopStoreCover[]
  onPickCover: (key: string) => void
  /** A picture the creator chose or dropped; the page checks its type and size. */
  onUpload: (file: File) => void
  /**
   * Why the chosen or latest picture cannot be used. It is announced when it appears, and describes the covers and
   * the chosen tile.
   */
  coverError?: string
  description: string
  onDescription: (value: string) => void
  links: ShopStoreLinkField[]
  onLink: (type: ShopStoreLinkType, value: string) => void
  busy: boolean
  canSave: boolean
  onSave: () => void
  /** The save's progress and outcome, under the form. */
  status?: ReactNode
}) {
  const coverGroup = useId()
  const coverErrorId = useId()
  const describedBy = coverError ? coverErrorId : undefined
  return (
    <form
      className={styles.form}
      onSubmit={event => {
        event.preventDefault()
        if (canSave) onSave()
      }}
    >
      <fieldset className={styles.field} disabled={busy} aria-describedby={describedBy}>
        <legend className={styles.label}>Store cover</legend>
        <div className={styles.covers}>
          {covers.map(cover => (
            // One choice among the covers: each picture is the label of the shared Radio in its corner.
            <label
              key={cover.key}
              className={styles.cover}
              data-selected={cover.selected}
              data-variant={cover.custom ? 'custom' : undefined}
            >
              <img src={cover.url} alt="" loading="lazy" />
              <Radio
                className={styles.coverRadio}
                name={coverGroup}
                value={cover.key}
                checked={cover.selected}
                onChange={() => onPickCover(cover.key)}
                // A checked radio fires no change when it is clicked again, yet that click is still a choice: it
                // keeps this cover over a picture still being read.
                onClick={() => {
                  if (cover.selected) onPickCover(cover.key)
                }}
                aria-describedby={cover.selected ? describedBy : undefined}
                variant="filled"
                look="check"
                aria-label={cover.label}
              />
            </label>
          ))}
          <CoverUploader
            className={styles.upload}
            label="Upload your own"
            title="Upload your own"
            accept="image/png, image/jpeg, image/webp"
            disabled={busy}
            onSelect={onUpload}
          />
        </div>
        {coverError ? (
          // An alert, because the message follows a picture's read and Save gives no other sign of it.
          <div role="alert">
            <FieldError id={coverErrorId}>{coverError}</FieldError>
          </div>
        ) : null}
      </fieldset>
      <WebTextarea
        label="Description"
        rows={4}
        value={description}
        disabled={busy}
        onChange={event => onDescription(event.target.value)}
      />
      {links.map(link => {
        const Icon = LINK_ICON[link.type]
        return (
          <InputWebCreatorTools
            key={link.type}
            label={link.label}
            type={link.type === 'website' ? 'url' : 'text'}
            value={link.value}
            placeholder={link.placeholder}
            description={link.prefix}
            error={link.error}
            disabled={busy}
            leadingIcon={<Icon aria-hidden />}
            onChange={event => onLink(link.type, event.target.value)}
          />
        )
      })}
      <div className={styles.actions}>
        <Button
          type="submit"
          size="md"
          className={styles.save}
          disabled={!canSave}
          data-testid="store-settings-save"
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
      {status}
    </form>
  )
}
