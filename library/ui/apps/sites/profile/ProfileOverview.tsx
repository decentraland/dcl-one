import type { ReactNode } from 'react'

import { Button } from '../../../index'
import {
  GeneralEdit,
  GeneralLink,
  ProfileCountry,
  ProfileGender,
  ProfileHobbies,
  ProfileLanguage,
  ProfileProfession,
  ProfilePronouns,
  ProfileRealName,
  ProfileRelationship
} from '../../../foundations/icons'

import { ProfileBadges, type ProfileBadgeItem } from './ProfileBadges'
import { useBrokenImage } from '../useBrokenImage'
import styles from './ProfileOverview.module.css'
import { useProfileCopy } from './profile-copy'

const INFO_ICONS: Record<string, ReactNode> = {
  country: <ProfileCountry size={20} />,
  language: <ProfileLanguage size={20} />,
  pronouns: <ProfilePronouns size={20} />,
  relationship_status: <ProfileRelationship size={20} />,
  gender: <ProfileGender size={20} />,
  profession: <ProfileProfession size={20} />,
  real_name: <ProfileRealName size={20} />,
  favorite_hobby: <ProfileHobbies size={20} />
}

/** A second safety net for any caller: only http(s) links are rendered. */
function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** A passive live portrait with the full-body snapshot while the preview is unavailable. */
export function AvatarBody({
  imageUrl,
  name,
  preview
}: {
  imageUrl?: string
  name: string
  preview?: { content: ReactNode; ready: boolean }
}) {
  const copy = useProfileCopy()
  const snapshot = preview?.ready ? undefined : imageUrl
  const { broken, ref, onError } = useBrokenImage(snapshot)
  return (
    <div className={styles.body}>
      {snapshot && !broken ? (
        <img
          ref={ref}
          className={styles.bodyImage}
          src={snapshot}
          alt={copy.avatarAlt(name)}
          onError={onError}
        />
      ) : null}
      {preview ? (
        <div
          className={styles.bodyPreview}
          role="img"
          aria-label={copy.avatarAlt(name)}
          aria-hidden={!preview.ready}
        >
          {preview.content}
        </div>
      ) : null}
    </div>
  )
}

export function EquippedItems({ children }: { children: ReactNode }) {
  const copy = useProfileCopy()
  return (
    <div className={styles.section}>
      <h2 className={styles.title}>{copy.equippedItems}</h2>
      {children}
    </div>
  )
}

type ProfileOverviewProps = {
  own: boolean
  bio: string
  info: readonly { key: string; label: string; value: string }[]
  links: readonly { url: string; title: string }[]
  badges: readonly ProfileBadgeItem[]
  badgesLoading: boolean
  badgesError: boolean
  editHref: string
  equipped: ReactNode
}

export function ProfileOverview({
  own,
  bio,
  info,
  links: profileLinks,
  badges,
  badgesLoading,
  badgesError,
  editHref,
  equipped
}: ProfileOverviewProps) {
  const copy = useProfileCopy()
  const emptyBio = own ? copy.emptyBioOwn : copy.emptyBioMember
  const links = profileLinks.filter((link) => isHttpUrl(link.url))
  return (
    <div className={styles.root}>
      <section className={styles.surface}>
        {own ? (
          <Button
            className={styles.edit}
            variant="dark"
            size="md"
            href={editHref}
            aria-label={copy.editProfile}
            trailingIcon={<GeneralEdit size={18} aria-hidden="true" />}
          >
            {copy.edit}
          </Button>
        ) : null}
        <div className={styles.section}>
          <ProfileBadges
            badges={badges}
            loading={badgesLoading}
            copy={copy}
            emptyText={copy.noBadges}
            // A failed background re-read keeps the badges already shown.
            errorText={badgesError ? copy.badgesUnavailable : undefined}
          />
        </div>
        <div className={styles.section}>
          <h2 className={styles.title}>{copy.about}</h2>
          {bio ? <p className={styles.bio}>{bio}</p> : <p className={styles.empty}>{emptyBio}</p>}
          {info.length > 0 ? (
            <dl className={styles.info}>
              {info.map((item) => {
                const icon = Object.hasOwn(INFO_ICONS, item.key) ? INFO_ICONS[item.key] : null
                return (
                  <div key={item.key} className={styles.infoItem}>
                    <dt className={styles.infoLabel}>
                      {icon ? <span className={styles.infoIcon}>{icon}</span> : null}
                      {Object.hasOwn(copy.infoLabels, item.key)
                        ? copy.infoLabels[item.key]
                        : item.label}
                    </dt>
                    <dd className={styles.infoValue}>{item.value}</dd>
                  </div>
                )
              })}
            </dl>
          ) : null}
        </div>
        {links.length > 0 ? (
          <div className={styles.section}>
            <h2 className={styles.title}>{copy.links}</h2>
            <ul className={styles.links}>
              {links.map((link, index) => (
                <li key={`${index}-${link.url}`}>
                  <a
                    className={styles.link}
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <GeneralLink size={22} aria-hidden="true" />
                    {link.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
      <section className={styles.surface}>{equipped}</section>
    </div>
  )
}
