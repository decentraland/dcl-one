import type { ComponentProps } from 'react'
import { ShopCategoryGlyph } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { BodyShapeType } from '@/data/lib/creators/items'
import { EmotePlayMode } from '@/data/lib/creators/itemFactory'
import { LoopIcon, PlayOnceIcon } from '../Icons'
import styles from './ItemIcons.module.css'

type GlyphName = ComponentProps<typeof ShopCategoryGlyph>['name']

// Wearable categories + emote categories share one namespace, like the i18n labels.
const CATEGORY_ICONS: Record<string, GlyphName> = {
  eyebrows: 'cat-eyebrows',
  eyes: 'cat-eyes',
  facial_hair: 'cat-facial-hair',
  hair: 'cat-hair',
  body_shape: 'cat-skins',
  mouth: 'cat-mouth',
  upper_body: 'cat-upper',
  lower_body: 'cat-lower',
  feet: 'cat-feet',
  earring: 'cat-earring',
  eyewear: 'cat-eyewear',
  hat: 'cat-hat',
  helmet: 'cat-helmet',
  mask: 'cat-mask',
  tiara: 'cat-tiara',
  top_head: 'cat-top-head',
  skin: 'cat-skins',
  hands_wear: 'cat-handwear',
  head: 'cat-head',
  accessories: 'cat-accessories',
  dance: 'emote-dance',
  stunt: 'emote-stunt',
  greetings: 'emote-greetings',
  fun: 'emote-fun',
  poses: 'emote-poses',
  reactions: 'emote-reactions',
  horror: 'emote-horror',
  miscellaneous: 'emote-misc'
}

const BODY_SHAPE_ICONS: Record<BodyShapeType, GlyphName> = {
  [BodyShapeType.MALE]: 'gender-male',
  [BodyShapeType.FEMALE]: 'gender-female',
  [BodyShapeType.BOTH]: 'gender-unisex'
}

const Glyph = ({ name, label }: { name: GlyphName; label: string }) => (
  <ShopCategoryGlyph name={name} size={20} role="img" aria-label={label} aria-hidden={false} className={styles.glyph} />
)

type CategoryProps = {
  category: string
  /** Renders the translated category name next to the glyph. */
  withLabel?: boolean
  testId?: string
}

/** The category glyph (upper body, hat, dance, ...), optionally with its label. */
export function CategoryIcon({ category, withLabel = false, testId = 'category-icon' }: CategoryProps) {
  const { t } = useTranslation()
  const glyph = CATEGORY_ICONS[category]
  const label = t(`collection_detail_page.category.${category}`)
  const icon = glyph ? <Glyph name={glyph} label={label} /> : null
  if (!withLabel) return icon
  return (
    <span className={styles.labeled} data-testid={testId} data-category={category}>
      {icon}
      <span>{label}</span>
    </span>
  )
}

type BodyShapeProps = {
  bodyShape: BodyShapeType
  withLabel?: boolean
  testId?: string
}

/** The body-shape glyph (male / female / unisex), optionally with its label. */
export function BodyShapeIcon({ bodyShape, withLabel = false, testId = 'body-shape-icon' }: BodyShapeProps) {
  const { t } = useTranslation()
  const label = t(`collection_detail_page.body_type.${bodyShape}`)
  const icon = <Glyph name={BODY_SHAPE_ICONS[bodyShape]} label={label} />
  if (!withLabel) return icon
  return (
    <span className={styles.labeled} data-testid={testId} data-body-shape={bodyShape}>
      {icon}
      <span>{label}</span>
    </span>
  )
}

type PlayModeProps = {
  playMode: EmotePlayMode
  withLabel?: boolean
  testId?: string
}

/** The emote play-mode glyph (loop / play once), optionally with its label. */
export function PlayModeIcon({ playMode, withLabel = false, testId = 'play-mode-icon' }: PlayModeProps) {
  const { t } = useTranslation()
  const label = t(`collection_detail_page.play_mode.${playMode}`)
  const Glyph = playMode === EmotePlayMode.LOOP ? LoopIcon : PlayOnceIcon
  const icon = <Glyph role="img" aria-label={label} aria-hidden={false} />
  if (!withLabel) return icon
  return (
    <span className={styles.labeled} data-testid={testId} data-play-mode={playMode}>
      {icon}
      <span>{label}</span>
    </span>
  )
}
