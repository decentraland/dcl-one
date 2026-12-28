// React profile passport — the local player's card. Data comes from the bridge's
// getProfile relay (getPlayer + cached profile). Built on the design system.

import { Avatar, ControlButton } from '../../design'
import { shortAddr, splitName, userColor } from '@explorer-core/lib/identity'
import { isValidLinkUrl } from '@explorer-core/features/profile/profileFields'
import type { ProfileState } from '../session/useEngineSession'
import { promptedLink } from '../../lib/promptedLink'
import styles from './ProfilePanel.module.css'

export function ProfilePanel({
  profile,
  onOpenLink
}: {
  profile: ProfileState
  /** Asks the player, then opens a profile link: the links open only through it. */
  onOpenLink: (url: string) => void
}): React.JSX.Element | null {
  if (!profile.open) return null
  const p = profile.data
  const labelName = p ? (p.name.trim() ? p.name : shortAddr(p.address)) : ''
  const { base, tag } = splitName(labelName)
  const color = p ? userColor(p.address, p.name, p.hasClaimedName, p.nameColor) : 'var(--fill-4)'
  // Only links a browser opens as a page are drawn as links (a profile deployed elsewhere may carry another scheme).
  const links = (p?.links ?? []).filter((l) => isValidLinkUrl(l.url))

  return (
    <div className={styles.root}>
      <header className={styles.head}>
        <span className={styles.title}>Profile</span>
        <ControlButton variant="solid" className={styles.closeGlyph} aria-label="Close profile" onClick={profile.toggle}>
          ×
        </ControlButton>
      </header>

      {!p ? (
        <div className={styles.empty}>Profile unavailable.</div>
      ) : (
        <div className={styles.body}>
          <Avatar src={p.picture} name={base} color={color} size={88} status="online" />
          <div className={styles.name} style={{ color }}>
            {base}
            {tag && <span className={styles.tag}>{tag}</span>}
          </div>
          <div className={styles.addr}>{shortAddr(p.address)}</div>
          {p.isGuest && <span className={styles.guest}>Guest</span>}
          {p.description && <p className={styles.desc}>{p.description}</p>}
          {links.length > 0 && (
            <div className={styles.links}>
              {links.map((l) => (
                <a key={l.url} className={styles.link} {...promptedLink(l.url, onOpenLink)}>
                  {l.title}
                </a>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
