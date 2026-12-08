import { EmoteCategory, WearableCategory } from '@dcl/schemas'
import type { ValidationIssue } from '@/data/lib/creators/validation'
import type { Mapping, Mappings } from '@/data/lib/creators/mappings'
import { VIDEO_PATH, cleanAssetName, isImageFile, isModelFile } from '@/data/lib/creators/itemFiles'
import { EmotePlayMode, ITEM_NAME_MAX_LENGTH, isValidItemName } from '@/data/lib/creators/itemFactory'
import { getItemSizeLimit, isOverSizeLimit, type ItemSize } from '@/data/lib/creators/itemSize'
import { BodyShapeType, ItemType, getMissingBodyShapeType, type Item, type ItemMetrics } from '@/data/lib/creators/items'
import { applyPreviewResult, type PreviewResult } from '@/data/lib/creators/draftPreview'
import type { UploadFailureReason } from '@/data/lib/creators/uploadItems'
import type { BoundRefusal } from '@/data/lib/creators/builder'
import type { AnimationMetrics } from '@/data/lib/creators/models'
import { DEFAULT_RARITY } from '@/data/lib/creators/rarities'
import { IMAGE_WEARABLE_CATEGORIES, hidesForCategory } from '@/data/lib/creators/wearableCategories'

export type DraftStatus = 'processing' | 'ready' | 'failed'

export type ItemDraft = {
  id: string
  fileName: string
  name: string
  status: DraftStatus
  errorKey?: string
  errorParams?: Record<string, string | number>
  type: ItemType | null
  contents: Record<string, Blob>
  model: string
  bodyShape: BodyShapeType
  bodyShapeLocked: boolean
  isSmart: boolean
  requiredPermissions: string[]
  isVariant: boolean
  variantTargetId: string | null
  category: string | null
  suggestedCategory: string | null
  rarity: string
  description: string
  utility: string
  tags: string[]
  blockVrmExport: boolean
  hides: string[]
  playMode: EmotePlayMode
  thumbnail: string | null
  isAutoThumbnail: boolean
  autoThumbnailCategory: string | null
  metrics: ItemMetrics | null
  emoteMetrics: AnimationMetrics | null
  validationIssues: ValidationIssue[]
  validatedCategory: string | null
  mapping: Mapping | null
  keptMappings: Mappings | null
  urnSuffix: string | null
  checked: boolean
}

export type AddItemsView = 'details' | 'error'

export type AddItemsState = {
  drafts: ItemDraft[]
  selectedId: string | null
  view: AddItemsView
  failureReason: UploadFailureReason | null
  refusal: BoundRefusal | null
  isUploading: boolean
}

export function createDraft(file: File, { nameFromFile = true } = {}): ItemDraft {
  return {
    id: crypto.randomUUID(),
    fileName: file.name,
    name: nameFromFile ? cleanAssetName(file.name).slice(0, ITEM_NAME_MAX_LENGTH) : '',
    status: 'processing',
    type: null,
    contents: {},
    model: '',
    bodyShape: BodyShapeType.BOTH,
    bodyShapeLocked: false,
    isSmart: false,
    requiredPermissions: [],
    isVariant: false,
    variantTargetId: null,
    category: null,
    suggestedCategory: null,
    rarity: DEFAULT_RARITY,
    description: '',
    utility: '',
    tags: [],
    blockVrmExport: false,
    hides: [],
    playMode: EmotePlayMode.SIMPLE,
    thumbnail: null,
    isAutoThumbnail: false,
    autoThumbnailCategory: null,
    metrics: null,
    emoteMetrics: null,
    validationIssues: [],
    validatedCategory: null,
    mapping: null,
    keptMappings: null,
    urnSuffix: null,
    checked: false
  }
}

export function createInitialState(drafts: ItemDraft[]): AddItemsState {
  return {
    drafts,
    selectedId: drafts[0]?.id ?? null,
    view: 'details',
    failureReason: null,
    refusal: null,
    isUploading: false
  }
}

export type AddItemsAction =
  | { type: 'draftsAdded'; drafts: ItemDraft[] }
  | { type: 'draftAnalyzed'; id: string; patch: Partial<ItemDraft> }
  | { type: 'draftPreviewed'; id: string; result: PreviewResult }
  | { type: 'draftFailed'; id: string; errorKey: string; errorParams?: Record<string, string | number> }
  | { type: 'draftSelected'; id: string }
  | { type: 'draftRemoved'; id: string }
  | { type: 'draftUpdated'; id: string; patch: Partial<ItemDraft> }
  | { type: 'draftChecked'; id: string }
  | { type: 'uploadStarted' }
  | {
      type: 'uploadFailed'
      failureReason: UploadFailureReason
      failedDraftIds: string[]
      refusal?: BoundRefusal | null
    }
  | { type: 'retryRequested' }

export function isValidationStale(draft: ItemDraft): boolean {
  return (
    draft.status === 'ready' &&
    draft.type === ItemType.WEARABLE &&
    !isImageFile(draft.model) &&
    draft.category !== draft.validatedCategory
  )
}

function updateDraft(state: AddItemsState, id: string, update: (draft: ItemDraft) => ItemDraft): AddItemsState {
  return { ...state, drafts: state.drafts.map(draft => (draft.id === id ? update(draft) : draft)) }
}

export function addItemsReducer(state: AddItemsState, action: AddItemsAction): AddItemsState {
  switch (action.type) {
    case 'draftsAdded': {
      const drafts = [...state.drafts, ...action.drafts]
      return { ...state, drafts, selectedId: state.selectedId ?? action.drafts[0]?.id ?? null }
    }
    case 'draftAnalyzed':
      return updateDraft(state, action.id, draft => ({ ...draft, ...action.patch, status: 'ready' }))
    case 'draftPreviewed':
      return updateDraft(state, action.id, draft => applyPreviewResult(draft, action.result))
    case 'draftFailed':
      return updateDraft(state, action.id, draft => ({
        ...draft,
        status: 'failed',
        errorKey: action.errorKey,
        errorParams: action.errorParams
      }))
    case 'draftSelected':
      return state.drafts.some(draft => draft.id === action.id) ? { ...state, selectedId: action.id } : state
    case 'draftRemoved': {
      const drafts = state.drafts
        .filter(draft => draft.id !== action.id)
        .map(draft =>
          draft.variantTargetId === action.id ? { ...draft, variantTargetId: null, checked: false } : draft
        )
      const selectedId =
        state.selectedId === action.id
          ? (drafts[
              Math.min(
                state.drafts.findIndex(draft => draft.id === action.id),
                drafts.length - 1
              )
            ]?.id ?? null)
          : state.selectedId
      return { ...state, drafts, selectedId }
    }
    case 'draftUpdated':
      return updateDraft(state, action.id, draft => ({
        ...draft,
        ...action.patch,
        ...(action.patch.category !== undefined ? { hides: hidesForCategory(action.patch.category, draft.hides) } : {}),
        checked: false
      }))
    case 'draftChecked': {
      const checkedState = updateDraft(state, action.id, draft => ({ ...draft, checked: true }))
      const index = checkedState.drafts.findIndex(draft => draft.id === action.id)
      const ordered = [...checkedState.drafts.slice(index + 1), ...checkedState.drafts.slice(0, index)]
      const next = ordered.find(draft => !draft.checked)
      return { ...checkedState, selectedId: next?.id ?? action.id }
    }
    case 'uploadStarted':
      return { ...state, isUploading: true }
    case 'uploadFailed': {
      const failed = new Set(action.failedDraftIds)
      const drafts = state.drafts.filter(draft => failed.has(draft.id))
      return {
        ...state,
        drafts,
        selectedId: drafts[0]?.id ?? null,
        view: 'error',
        failureReason: action.failureReason,
        refusal: action.refusal ?? null,
        isUploading: false
      }
    }
    case 'retryRequested':
      return { ...state, view: 'details', failureReason: null, refusal: null }
  }
}

export type VariantTargetOption = {
  id: string
  label: string
  bodyShape: BodyShapeType
}

/**
 * Items a single-shape draft can become a representation of: unpublished wearables missing exactly its body shape,
 * of the same kind (a PNG pairs only with face categories, a model only with model categories).
 */
export function getVariantTargets(
  draft: ItemDraft,
  drafts: ItemDraft[],
  collectionItems: Item[]
): VariantTargetOption[] {
  if (draft.bodyShape === BodyShapeType.BOTH) return []
  const targetShape = draft.bodyShape === BodyShapeType.MALE ? BodyShapeType.FEMALE : BodyShapeType.MALE
  const isImage = isImageWearable(draft)

  const draftTargets = drafts
    .filter(
      candidate =>
        candidate.id !== draft.id &&
        candidate.status === 'ready' &&
        candidate.type === ItemType.WEARABLE &&
        !candidate.isVariant &&
        candidate.bodyShape === targetShape &&
        isImageWearable(candidate) === isImage &&
        candidate.name.trim().length > 0
    )
    .map(candidate => ({ id: candidate.id, label: candidate.name, bodyShape: candidate.bodyShape }))

  const itemTargets = collectionItems
    .filter(
      item =>
        item.type === ItemType.WEARABLE &&
        !item.isPublished &&
        getMissingBodyShapeType(item) === draft.bodyShape &&
        isImageCategory(item.data.category) === isImage
    )
    .map(item => ({ id: item.id, label: item.name, bodyShape: targetShape }))

  return [...draftTargets, ...itemTargets]
}

function isImageCategory(category: string | undefined): boolean {
  return category !== undefined && IMAGE_WEARABLE_CATEGORIES.includes(category)
}

export function isImageWearable(draft: ItemDraft): boolean {
  return draft.type !== ItemType.EMOTE && !Object.keys(draft.contents).some(isModelFile)
}

export function getCategoryOptions(draft: ItemDraft): string[] {
  if (draft.type === ItemType.EMOTE) {
    return EmoteCategory.schema.enum as string[]
  }
  if (isImageWearable(draft)) return IMAGE_WEARABLE_CATEGORIES
  return (WearableCategory.schema.enum as string[]).filter(
    category => category !== (WearableCategory.BODY_SHAPE as string) && !IMAGE_WEARABLE_CATEGORIES.includes(category)
  )
}

export type DraftRules = {
  linked?: boolean
  requiresMapping?: boolean
}

/** The size limit of the item a draft is saved as: a body-shape variant joins its target, so the target's category decides (9 MB for a skin, 3 MB otherwise). */
export function getDraftSizeLimit(draft: ItemDraft, drafts: ItemDraft[], collectionItems: Item[]): number {
  if (!draft.isVariant) return getItemSizeLimit(draft.type, draft.category)
  const batchTarget = drafts.find(candidate => candidate.id === draft.variantTargetId)
  const category = batchTarget
    ? batchTarget.category
    : collectionItems.find(item => item.id === draft.variantTargetId)?.data.category
  return getItemSizeLimit(draft.type, category)
}

export function draftSizeInputs(drafts: ItemDraft[]): unknown[] {
  return drafts.flatMap(draft => [
    draft.id,
    draft.status,
    draft.type,
    draft.bodyShape,
    draft.rarity,
    draft.model,
    draft.isVariant,
    draft.variantTargetId,
    draft.contents
  ])
}

/** Whether the draft meets every requirement to be saved (mirrors legacy validateItemDraft). An unknown `size` blocks nothing, since the upload measures again. */
export function isDraftComplete(
  draft: ItemDraft,
  drafts: ItemDraft[],
  collectionItems: Item[],
  rules: DraftRules = {},
  size: ItemSize | null = null
): boolean {
  if (draft.status !== 'ready' || !draft.type || !draft.thumbnail || !draft.metrics) return false
  if (size && isOverSizeLimit(size)) return false
  if (draft.isSmart && !draft.contents[VIDEO_PATH]) return false

  if (draft.isVariant) {
    if (!draft.variantTargetId) return false
    return getVariantTargets(draft, drafts, collectionItems).some(target => target.id === draft.variantTargetId)
  }

  if (!isValidItemName(draft.name)) return false
  if (!draft.category) return false
  if (rules.linked) return !rules.requiresMapping || draft.mapping !== null
  return !!draft.rarity
}
