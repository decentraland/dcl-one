// The Me panel: name, wallet address, invite link, the player's pages and the exits, as unity-explorer's profile menu. A row whose action the bar does not pass is not drawn.

import { useEffect, useRef, useState } from 'react'
import { showConfirm, showToast, VerifiedBadge } from '../../../design'
import { isAddress, shortWallet, splitName, userColor } from '@explorer-core/lib/identity'
import type { Profile } from '@explorer-core/engine/protocol'
import profileIcon from '../../../assets/sidebar-rail/me-profile.svg?no-inline'
import badgesIcon from '../../../assets/sidebar-rail/me-badges.svg?no-inline'
import signOutIcon from '../../../assets/sidebar-rail/me-sign-out.svg?no-inline'
import exitIcon from '../../../assets/sidebar-rail/me-exit.svg?no-inline'
import copyIcon from '../../../assets/sidebar-rail/me-copy.svg?no-inline'
import inviteIcon from '../../../assets/sidebar-rail/me-invite.svg?no-inline'
import styles from './MePanel.module.css'
import { MenuDivider, MenuList, MenuPanel, MenuRow } from '@dcl/one-ui'

export interface MePanelProps {
  /** The local player; the head is left out until the profile has loaded. */
  profile: Pick<Profile, 'address' | 'name' | 'hasClaimedName' | 'nameColor'> | null
  /** The player's invite link, copied by INVITE FRIENDS; the button is left out without one. */
  inviteLink?: string
  onProfile: () => void
  onBadges?: () => void
  onSignOut?: () => void
  onExit?: () => void
  onClose: () => void
}

const COPIED_MS = 1200

const art = (src: string): React.JSX.Element => <img src={src} alt="" draggable={false} />

export function MePanel({ profile, inviteLink, onProfile, onBadges, onSignOut, onExit, onClose }: MePanelProps): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(copiedTimer.current), [])

  const pick = (act: () => void) => (): void => {
    act()
    onClose()
  }
  const askSignOut = (signOut: () => void) => (e: React.MouseEvent<HTMLButtonElement>): void => {
    e.currentTarget.focus()
    void showConfirm({ title: 'Sign out?', body: 'You leave the world and return to the start screen.', cancelLabel: 'Cancel', confirmLabel: 'Sign Out' }).then((confirmed) => {
      if (!confirmed) return
      signOut()
      onClose()
    })
  }
  const copy = (address: string): void => {
    navigator.clipboard?.writeText(address).then(
      () => {
        setCopied(true)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS)
      },
      () => {}
    )
  }

  const copyInvite = (link: string): void => {
    navigator.clipboard?.writeText(link).then(
      () => showToast('Link copied!', { key: 'invite-link' }),
      () => {}
    )
  }

  const color = profile != null ? userColor(profile.address, profile.name, profile.hasClaimedName, profile.nameColor) : undefined
  const wallet = profile != null && isAddress(profile.address) ? profile.address : null
  const { base, tag } = splitName(profile?.name ?? '')
  const shownTag = tag !== '' ? tag : profile != null && !profile.hasClaimedName && wallet != null ? `#${wallet.slice(-4)}` : ''
  const footer = onSignOut != null || onExit != null

  return (
    <MenuPanel label="Me" className={styles.root}>
      {profile != null && (
        <>
          <div className={styles.head}>
            <p className={styles.name} style={{ '--me-name': color } as React.CSSProperties}>
              <span className={styles.base}>{base}</span>
              {shownTag !== '' && <span className={styles.tag}>{shownTag}</span>}
              {profile.hasClaimedName && <VerifiedBadge size={16} />}
            </p>
            {wallet != null && (
              <button type="button" className={styles.pill} title="Copy address" onClick={() => copy(wallet)}>
                <span aria-live="polite">{copied ? 'Copied' : shortWallet(wallet)}</span>
                <span className={styles.copy} aria-hidden="true">
                  {art(copyIcon)}
                </span>
              </button>
            )}
            {inviteLink != null && (
              <button type="button" className={`${styles.pill} ${styles.invite}`} onClick={() => copyInvite(inviteLink)}>
                <span className={styles.glyph} aria-hidden="true">
                  {art(inviteIcon)}
                </span>
                INVITE FRIENDS
                <span className={styles.copy} aria-hidden="true">
                  {art(copyIcon)}
                </span>
              </button>
            )}
          </div>
          <MenuDivider />
        </>
      )}
      <MenuList>
        <MenuRow icon={art(profileIcon)} label="Profile" onClick={pick(onProfile)} />
        {onBadges != null && <MenuRow icon={art(badgesIcon)} label="Badges" onClick={pick(onBadges)} />}
      </MenuList>
      {footer && (
        <>
          <MenuDivider />
          <MenuList>
            {onSignOut != null && <MenuRow icon={art(signOutIcon)} label="Sign Out" aria-haspopup="dialog" onClick={askSignOut(onSignOut)} />}
            {onExit != null && <MenuRow icon={art(exitIcon)} label="Exit" onClick={pick(onExit)} />}
          </MenuList>
        </>
      )}
    </MenuPanel>
  )
}
