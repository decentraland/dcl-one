import { RarityTag } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { formatRarityLabel, isRarity } from '@/data/lib/creators/rarities'

type Props = {
  rarity: string
  /** Appends the max supply — "LEGENDARY (100)" / "EPIC (1K)" — the default everywhere items are listed. */
  showSupply?: boolean
  testId?: string
}

/** The rarity label used in every item list, detail and review table: the library's semi-transparent rarity tag. */
export function RarityPill({ rarity, showSupply = true, testId = 'rarity-pill' }: Props) {
  const { t } = useTranslation()
  const known = isRarity(rarity)
  const label = known ? t(`collection_detail_page.rarity.${rarity}`) : rarity
  const text = showSupply ? formatRarityLabel(label, rarity) : label

  return (
    <span data-testid={testId} data-rarity={rarity}>
      {known ? <RarityTag rarity={rarity} label={text} appearance="semi-transparent" /> : text}
    </span>
  )
}
