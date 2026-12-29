import { RarityTag } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { formatRaritySupply, isRarity } from '@/data/lib/creators/rarities'

type Props = {
  rarity: string
  /** Appends the max supply — "LEGENDARY (100)" / "EPIC (1K)" — the default everywhere items are listed. */
  showSupply?: boolean
  /** `responsive` draws Figma's smaller mobile tag on a phone. */
  viewport?: 'desktop' | 'responsive'
  testId?: string
}

/** The rarity label used in every item list, detail and review table: the library's semi-transparent rarity tag. */
export function RarityPill({ rarity, showSupply = true, viewport, testId = 'rarity-pill' }: Props) {
  const { t } = useTranslation()
  const known = isRarity(rarity)
  const label = known ? t(`collection_detail_page.rarity.${rarity}`) : rarity

  return (
    <span data-testid={testId} data-rarity={rarity}>
      {known ? (
        <RarityTag
          rarity={rarity}
          label={label}
          supply={showSupply ? formatRaritySupply(rarity) : undefined}
          appearance="semi-transparent"
          viewport={viewport}
        />
      ) : (
        label
      )}
    </span>
  )
}
