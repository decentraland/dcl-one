import { BodyShape, WearableCategory } from '@dcl/schemas'

type Rgb = [number, number, number]

export function rgbToHex([r, g, b]: Rgb): string {
  return [r, g, b]
    .map(channel =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')
}

const SKIN_RGB: Rgb[] = [
  [1, 0.8941177, 0.7764706],
  [1, 0.8666667, 0.7372549],
  [0.9490196, 0.7607843, 0.6470588],
  [0.8666667, 0.6941177, 0.5607843],
  [0.8, 0.6078432, 0.4666667],
  [0.6039216, 0.4627451, 0.3568628],
  [0.4392157, 0.3647059, 0.2784314],
  [0.4392157, 0.2980392, 0.2196078],
  [0.3215686, 0.172549, 0.1098039],
  [0.2352941, 0.1333333, 0.08627451]
]

const HAIR_RGB: Rgb[] = [
  [0.1098039, 0.1098039, 0.1098039],
  [0.2352941, 0.1294118, 0.04313726],
  [0.3568628, 0.1921569, 0.05882353],
  [0.4823529, 0.282353, 0.09411765],
  [0.5960785, 0.372549, 0.2156863],
  [0.5490196, 0.1254902, 0.07843138],
  [0.9137255, 0.509804, 0.2039216],
  [1, 0.7450981, 0.1568628]
]

const EYE_RGB: Rgb[] = [
  [0.2117647, 0.1490196, 0.1490196],
  [0.372549, 0.2235294, 0.1960784],
  [0.5254902, 0.3803922, 0.2588235],
  [0.7490196, 0.6196079, 0.3529412],
  [0.5294118, 0.5019608, 0.4705882],
  [0.6862745, 0.772549, 0.7803922],
  [0.1254902, 0.7019608, 0.9647059],
  [0.2235294, 0.4862745, 0.6901961],
  [0.282353, 0.8627451, 0.4588235],
  [0.2313726, 0.6235294, 0.3137255]
]

export const SKIN_COLORS: string[] = SKIN_RGB.map(rgbToHex)
export const HAIR_COLORS: string[] = HAIR_RGB.map(rgbToHex)
export const EYE_COLORS: string[] = EYE_RGB.map(rgbToHex)

export const BODY_SHAPES = [BodyShape.MALE, BodyShape.FEMALE] as const

export const BASE_WEARABLE_CATEGORIES = [
  WearableCategory.HAIR,
  WearableCategory.FACIAL_HAIR,
  WearableCategory.UPPER_BODY,
  WearableCategory.LOWER_BODY
] as const

export type BaseWearableCategory = (typeof BASE_WEARABLE_CATEGORIES)[number]

export type BaseWearable = {
  urn: string
  category: WearableCategory
  bodyShapes: BodyShape[]
  name: string
}

export type BaseWearableSelection = Record<BaseWearableCategory, string | null>

export type AvatarColors = { skin: string; eyes: string; hair: string }

export type AvatarAttributes = AvatarColors & {
  bodyShape: BodyShape
  baseWearableUrns: string[]
  hasOutfit: boolean
}

export function pickRandom<T>(items: readonly T[], random: () => number = Math.random): T | undefined {
  if (items.length === 0) return undefined
  return items[Math.floor(random() * items.length)]
}

export function getRandomBodyShape(random: () => number = Math.random): BodyShape {
  return pickRandom(BODY_SHAPES, random) ?? BodyShape.MALE
}

export function getRandomColors(random: () => number = Math.random): AvatarColors {
  return {
    skin: pickRandom(SKIN_COLORS, random) ?? SKIN_COLORS[0],
    eyes: pickRandom(EYE_COLORS, random) ?? EYE_COLORS[0],
    hair: pickRandom(HAIR_COLORS, random) ?? HAIR_COLORS[0]
  }
}

export function filterBaseWearables(
  catalog: BaseWearable[],
  category: WearableCategory,
  bodyShape: BodyShape
): BaseWearable[] {
  return catalog.filter(wearable => wearable.category === category && wearable.bodyShapes.includes(bodyShape))
}

// Every base wearable is modeled for both body shapes. Match by shape the outfits users tend to combine.
// Anything unlisted may be drawn by the random picker for either shape.
const BASE_WEARABLE_STYLES: Record<BodyShape, string[]> = {
  [BodyShape.MALE]: [
    'casual_hair_01',
    'casual_hair_02',
    'casual_hair_03',
    'cool_hair',
    'curtained_hair',
    'hair_coolshortstyle',
    'hair_oldie',
    'hair_punk',
    'hair_stylish_hair',
    'modern_hair',
    'punk',
    'semi_bold',
    'short_hair',
    'tall_front_01',
    'basketball_shorts',
    'striped_swim_suit',
    'swim_short'
  ],
  [BodyShape.FEMALE]: [
    'curly_hair',
    'double_bun',
    'hair_anime_01',
    'hair_bun',
    'hair_f_oldie',
    'hair_f_oldie_02',
    'hair_undere',
    'pony_tail',
    'shoulder_bob_hair',
    'shoulder_hair',
    'two_tails',
    'black_top',
    'brown_sleveless_dress',
    'elegant_striped_shirt',
    'f_blue_elegant_shirt',
    'f_blue_jacket',
    'f_body_swimsuit',
    'f_pride_t_shirt',
    'f_red_elegant_jacket',
    'f_sport_purple_tshirt',
    'lovely_yellow_shirt',
    'Red_topcoat',
    'roller_outfit',
    'school_shirt',
    'striped_top',
    'f_african_leggins',
    'f_brown_skirt',
    'f_capris',
    'f_country_pants',
    'f_diamond_leggings',
    'f_jeans',
    'f_red_modern_pants',
    'f_roller_leggings',
    'f_school_skirt',
    'f_short_blue_jeans',
    'f_short_colored_leggins',
    'f_sport_shorts',
    'f_stripe_long_skirt',
    'f_stripe_white_pants',
    'f_yoga_trousers'
  ]
}

function filterRandomBaseWearables(
  catalog: BaseWearable[],
  category: WearableCategory,
  bodyShape: BodyShape
): BaseWearable[] {
  const excluded = new Set(BASE_WEARABLE_STYLES[bodyShape === BodyShape.MALE ? BodyShape.FEMALE : BodyShape.MALE])
  return filterBaseWearables(catalog, category, bodyShape).filter(
    wearable => !excluded.has(wearable.urn.split(':').pop() ?? '')
  )
}

export function getRandomBaseWearables(
  catalog: BaseWearable[],
  bodyShape: BodyShape,
  random: () => number = Math.random
): BaseWearableSelection {
  const pick = (category: WearableCategory) =>
    pickRandom(filterRandomBaseWearables(catalog, category, bodyShape), random)?.urn ?? null
  return {
    [WearableCategory.HAIR]: pick(WearableCategory.HAIR),
    [WearableCategory.FACIAL_HAIR]: bodyShape === BodyShape.FEMALE ? null : pick(WearableCategory.FACIAL_HAIR),
    [WearableCategory.UPPER_BODY]: pick(WearableCategory.UPPER_BODY),
    [WearableCategory.LOWER_BODY]: pick(WearableCategory.LOWER_BODY)
  }
}

export const FIXED_BASE_WEARABLES: Record<BodyShape, string[]> = {
  [BodyShape.MALE]: ['urn:decentraland:off-chain:base-avatars:sneakers'],
  [BodyShape.FEMALE]: ['urn:decentraland:off-chain:base-avatars:bun_shoes']
}

export function toBaseWearableUrns(
  selection: BaseWearableSelection | null | undefined,
  bodyShape: BodyShape
): string[] {
  const picked = selection
    ? BASE_WEARABLE_CATEGORIES.flatMap(category => (selection[category] ? [selection[category]] : []))
    : []
  return [...picked, ...FIXED_BASE_WEARABLES[bodyShape]]
}

export function getBaseWearableName(urn: string): string {
  let name = urn.split(':').pop() ?? urn
  if (name.startsWith('f_') || name.startsWith('m_')) name = name.slice(2)
  return name
    .split('_')
    .map(part => {
      const numeric = Number(part)
      if (Number.isNaN(numeric)) return part
      return numeric <= 0 ? null : String(numeric + 1)
    })
    .filter((part): part is string => part !== null && part.length > 0)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}
