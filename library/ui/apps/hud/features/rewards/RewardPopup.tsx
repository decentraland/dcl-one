
import type { AppNotification } from '@explorer-core/engine/protocol'
import { rarityOf, rarityTile, type Rarity } from '../../design'
import { nativeProfileImage } from '@hud-host'
import { CategoryIcon } from '../backpack/categoryIcons'
import { clearArrivalPopups, queueArrivalPopup } from '../notifications/arrivalPopups'
import styles from './RewardPopup.module.css'
import { Button } from '@dcl/one-ui'

export const REWARD_TYPE = 'reward_in_progress'

export interface Reward {
  name?: string
  image?: string
  rarity: Rarity
  category?: string
}

function str(m: Record<string, unknown>, key: string): string | undefined {
  const v = m[key]
  return typeof v === 'string' && v !== '' ? v : undefined
}

export function rewardOf(n: AppNotification): Reward | null {
  if (n.type !== REWARD_TYPE) return null
  const m = n.metadata ?? {}
  const rarity = str(m, 'tokenRarity')?.toLowerCase()
  return {
    name: str(m, 'tokenName'),
    image: nativeProfileImage(str(m, 'tokenImage')),
    rarity: rarityOf(rarity),
    category: str(m, 'tokenCategory')?.toLowerCase()
  }
}

export function queueRewardPopups(list: AppNotification[]): void {
  for (const n of list) {
    const reward = rewardOf(n)
    if (reward == null) continue
    queueArrivalPopup({
      kind: 'reward',
      render: (close) => <RewardPopup reward={reward} onCollect={close} />,
      // Only COLLECT (or the central Cancel) dismisses it, not a stray click.
      backdropClickCloses: false
    })
  }
}

export function clearRewardPopups(): void {
  clearArrivalPopups('reward')
}

export function RaysPopup({ rarity = 'base', labelledBy, children }: { rarity?: string; labelledBy: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className={styles.root} data-rarity={rarity} role="dialog" aria-modal="true" aria-labelledby={labelledBy} onClick={(e) => e.stopPropagation()}>
      <span className={styles.rays} aria-hidden="true" />
      <div className={styles.content}>{children}</div>
    </div>
  )
}

export function ItemTile({ rarity, image, category }: { rarity: string; image?: string; category?: string }): React.JSX.Element {
  return (
    <div className={styles.item} style={{ backgroundImage: `url(${rarityTile(rarity)})` }}>
      {image != null && image !== '' && <img className={styles.thumb} src={image} alt="" />}
      {category != null && (
        <span className={styles.flap} aria-hidden="true">
          <span className={styles.flapTint} />
          <span className={styles.flapIcon}>
            <CategoryIcon category={category} size={20} />
          </span>
        </span>
      )}
    </div>
  )
}

export function RewardPopup({ reward, onCollect }: { reward: Reward; onCollect: () => void }): React.JSX.Element {
  return (
    <RaysPopup rarity={reward.rarity} labelledBy="reward-popup-title">
      <span className={styles.header}>Reward</span>
      <h2 id="reward-popup-title" className={styles.title}>New Item Unlocked!</h2>
      <ItemTile rarity={reward.rarity} image={reward.image} category={reward.category} />
      {reward.name != null && <p className={styles.name}>{reward.name}</p>}
      <p className={styles.note}>Processing may take a few minutes, but you&apos;ll be notified as soon as it&apos;s in your Backpack!</p>
      <Button appearance="hud" size="lg" onClick={onCollect}>
        COLLECT
      </Button>
    </RaysPopup>
  )
}
