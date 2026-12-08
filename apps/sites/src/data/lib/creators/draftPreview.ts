import { WearableCategory } from '@dcl/schemas'
import { convertImageIntoWearableThumbnail, dataURLToBlob } from './media'
import { THUMBNAIL_PATH, isImageFile } from './itemFiles'
import type { ItemMetrics, ItemType } from './items'
import { isAutoThumbnailStale } from './thumbnailPose'
import type { ValidationIssue } from './validation'

export type PreviewDraft = {
  id: string
  type: ItemType | null
  contents: Record<string, Blob>
  model: string
  category: string | null
  rarity: string
  isSmart: boolean
  requiredPermissions: string[]
  metrics: ItemMetrics | null
  thumbnail: string | null
  isAutoThumbnail: boolean
  autoThumbnailCategory: string | null
  validationIssues: ValidationIssue[]
}

export type PreviewResult = {
  metrics: ItemMetrics
  thumbnail: string | null
  thumbnailCategory: string | null
}

/** Lands a preview result on the draft as it is now, not as it was when the render started: a thumbnail picked meanwhile wins, and files added meanwhile are kept. */
export function applyPreviewResult<T extends PreviewDraft>(draft: T, result: PreviewResult): T {
  const measured = { ...draft, metrics: result.metrics }
  const pickedMeanwhile = !!draft.thumbnail && !draft.isAutoThumbnail
  if (!result.thumbnail || pickedMeanwhile) return measured
  const blob = dataURLToBlob(result.thumbnail)
  return {
    ...measured,
    thumbnail: result.thumbnail,
    isAutoThumbnail: true,
    autoThumbnailCategory: result.thumbnailCategory,
    contents: blob ? { ...draft.contents, [THUMBNAIL_PATH]: blob } : draft.contents
  }
}

export function needsPreviewData(draft: PreviewDraft): boolean {
  if (!draft.type) return false
  if (isImageFile(draft.model)) return false
  return !draft.metrics || !draft.thumbnail || isAutoThumbnailStale(draft)
}

export function isThumbnailGenerating(draft: PreviewDraft): boolean {
  return needsPreviewData(draft) && (!draft.thumbnail || isAutoThumbnailStale(draft))
}

export async function imageThumbnailPatch(
  contents: Record<string, Blob>,
  model: string,
  category: string | null
): Promise<Pick<PreviewDraft, 'thumbnail' | 'contents'>> {
  const source = contents[THUMBNAIL_PATH] ?? contents[model]
  const thumbnail = await convertImageIntoWearableThumbnail(
    source,
    (category as WearableCategory | null) ?? WearableCategory.EYES
  )
  const thumbnailBlob = dataURLToBlob(thumbnail)
  return { thumbnail, contents: thumbnailBlob ? { ...contents, [THUMBNAIL_PATH]: thumbnailBlob } : contents }
}
