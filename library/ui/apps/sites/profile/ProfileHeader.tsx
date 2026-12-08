import type { CSSProperties, ReactNode } from 'react'

import { ProfilePic } from '../../../index'
import { GeneralVerified, GeneralWallet } from '../../../foundations/icons'

import { CopyAddress } from '../CopyAddress'

import styles from './ProfileHeader.module.css'

type ProfileHeaderProps = {
  address: string
  addressLabel: string
  name: string
  nameColor: string
  hasClaimedName: boolean
  avatarUrl?: string
  actions?: ReactNode
}

export function ProfileHeader({
  address,
  addressLabel,
  name,
  nameColor,
  hasClaimedName,
  avatarUrl,
  actions
}: ProfileHeaderProps) {
  return (
    <header className={styles.root} style={{ '--name-color': nameColor } as CSSProperties}>
      <div className={styles.identity}>
        <ProfilePic name={name} src={avatarUrl} size={76} compactOnMobile nameColor={nameColor} />
        <div className={styles.nameBlock}>
          <div className={styles.nameRow}>
            <h1 className={styles.name}>{name}</h1>
            {hasClaimedName ? (
              <span className={styles.verified} role="img" aria-label="Verified" title="Verified">
                <GeneralVerified size={20} aria-hidden="true" />
              </span>
            ) : (
              <span className={styles.discriminator}>#{address.slice(-4)}</span>
            )}
          </div>
          <div className={styles.addressRow}>
            <GeneralWallet size={18} aria-hidden="true" />
            <span className={styles.address}>{addressLabel}</span>
            <CopyAddress address={address} />
          </div>
        </div>
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </header>
  )
}
