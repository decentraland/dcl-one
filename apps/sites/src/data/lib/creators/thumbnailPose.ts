import { WearableCategory } from '@dcl/schemas'
import poseNicerIdle from './assets/poses/pose_nicer_idle.glb?url'

export const THUMBNAIL_POSE_BY_CATEGORY: Partial<Record<WearableCategory, string>> = {
  [WearableCategory.UPPER_BODY]: poseNicerIdle,
  [WearableCategory.SKIN]: poseNicerIdle
}

export function getThumbnailPose(category: string | null | undefined): string | null {
  return (category && THUMBNAIL_POSE_BY_CATEGORY[category as WearableCategory]) || null
}

export type AutoThumbnailInfo = {
  category: string | null
  isAutoThumbnail: boolean
  autoThumbnailCategory: string | null
}

export function isAutoThumbnailStale(draft: AutoThumbnailInfo): boolean {
  return draft.isAutoThumbnail && getThumbnailPose(draft.category) !== getThumbnailPose(draft.autoThumbnailCategory)
}
