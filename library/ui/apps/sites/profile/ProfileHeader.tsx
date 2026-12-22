import type { CSSProperties, ReactNode } from 'react'

import { ProfilePic } from '../../../index'
import { GeneralVerified, GeneralWallet } from '../../../foundations/icons'

import { readableOnDark } from '../../../components/ProfilePic/nameColor'

import { CopyAddress } from '../CopyAddress'

import styles from './ProfileHeader.module.css'
import { PROFILE_GRADIENT } from './profileGradient'
import { useProfileCopy } from './profile-copy'

// The header sits on the lighter end of the profile gradient.
const NAME_SURFACES = [PROFILE_GRADIENT.start, PROFILE_GRADIENT.middle]

type ProfileHeaderProps = {
  address: string
  /** The address as the app shortens it for display (`0x1234…abcd`); the copy button copies `address`. */
  addressLabel: string
  name: string
  nameColor: string
  /** A claimed NAME shows the verified mark; an unclaimed one the `#1234` suffix. */
  hasClaimedName: boolean
  avatarUrl?: string
  /** Buttons on the right: the owner's calls to action, or a member's. */
  actions?: ReactNode
}

/** Avatar, name and address on the left, actions on the right; stacked on narrow screens. */
export function ProfileHeader({
  address,
  addressLabel,
  name,
  nameColor,
  hasClaimedName,
  avatarUrl,
  actions
}: ProfileHeaderProps) {
  const copy = useProfileCopy()
  return (
    // The member's colour, lifted toward white only as far as the name needs to read on the gradient.
    <header
      className={styles.root}
      style={{ '--name-color': readableOnDark(nameColor, NAME_SURFACES) } as CSSProperties}
    >
      <div className={styles.identity}>
        <ProfilePic name={name} src={avatarUrl} size={72} nameColor={nameColor} />
        <div className={styles.nameBlock}>
          <div className={styles.nameRow}>
            <h1 className={styles.name}>{name}</h1>
            {hasClaimedName ? (
              <span
                className={styles.verified}
                role="img"
                aria-label={copy.verified}
                title={copy.verified}
              >
                <GeneralVerified size={20} aria-hidden="true" />
              </span>
            ) : (
              <span className={styles.discriminator}>#{address.slice(-4)}</span>
            )}
          </div>
          <div className={styles.addressRow}>
            <GeneralWallet size={18} aria-hidden="true" />
            <span className={styles.address}>{addressLabel}</span>
            <CopyAddress address={address} labels={copy.addressLabels} />
          </div>
        </div>
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </header>
  )
}
