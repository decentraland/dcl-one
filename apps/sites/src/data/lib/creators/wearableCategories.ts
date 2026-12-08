import { BodyPartCategory, EmoteCategory, WearableCategory } from '@dcl/schemas'
import { isModelFile } from './itemFiles'

export const IMAGE_WEARABLE_CATEGORIES: string[] = [
  WearableCategory.EYEBROWS,
  WearableCategory.EYES,
  WearableCategory.MOUTH
]

export function hidesForCategory(category: string | null | undefined, hides: string[]): string[] {
  if (category === (WearableCategory.SKIN as string)) return []
  return hides.filter(hide => hide !== category)
}

export const SKIN_HIDDEN_CATEGORIES: string[] = [
  BodyPartCategory.HEAD,
  BodyPartCategory.HANDS,
  WearableCategory.HAIR,
  WearableCategory.FACIAL_HAIR,
  WearableCategory.MOUTH,
  WearableCategory.EYEBROWS,
  WearableCategory.EYES,
  WearableCategory.UPPER_BODY,
  WearableCategory.LOWER_BODY,
  WearableCategory.FEET
]

export function isImageWearableContents(contents: Record<string, unknown>): boolean {
  return !Object.keys(contents).some(isModelFile)
}

function getCategoriesForContents(contents: Record<string, unknown>): string[] {
  if (isImageWearableContents(contents)) return IMAGE_WEARABLE_CATEGORIES
  return (WearableCategory.schema.enum as string[]).filter(category => !IMAGE_WEARABLE_CATEGORIES.includes(category))
}

export function getWearableCategoryOptions(contents: Record<string, unknown>): string[] {
  return getCategoriesForContents(contents).filter(category => category !== (WearableCategory.BODY_SHAPE as string))
}

export function getEmoteCategoryOptions(): string[] {
  return EmoteCategory.schema.enum as string[]
}

export function getHideableBodyPartCategories(contents: Record<string, unknown>): string[] {
  if (isImageWearableContents(contents)) return []
  return BodyPartCategory.schema.enum as string[]
}

/** Wearable slots this wearable may hide. `body_shape` and its own category are never offered (renderers ignore a self-hide) but stay selectable once hidden; a skin can't hide what it covers. */
export function getHideableWearableCategories(
  contents: Record<string, unknown>,
  category: string | null | undefined,
  currentHides: string[] = []
): string[] {
  let hideable = getCategoriesForContents(contents)
  if (category === (WearableCategory.SKIN as string)) {
    hideable = hideable.filter(
      candidate => !SKIN_HIDDEN_CATEGORIES.includes(candidate) && candidate !== (WearableCategory.SKIN as string)
    )
  }
  return hideable.filter(
    candidate =>
      (candidate !== (WearableCategory.BODY_SHAPE as string) && candidate !== category) ||
      currentHides.includes(candidate)
  )
}
