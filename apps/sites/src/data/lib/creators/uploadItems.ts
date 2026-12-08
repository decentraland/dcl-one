import {
  ALREADY_PUBLISHED_STATUS,
  BuilderServerError,
  boundRefusal,
  COLLECTION_LOCKED_STATUS,
  fetchContentSize,
  saveItem,
  type BoundRefusal
} from './builder'
import { ItemFileError, THUMBNAIL_PATH } from './itemFiles'
import {
  addRepresentationToItem,
  assertThumbnailSize,
  buildItem,
  type BuiltItem,
  type ItemDraftPayload
} from './itemFactory'
import { assertItemSize, type MeasureDeps } from './itemSize'
import type { Item } from './items'

export type UploadDraft = ItemDraftPayload & {
  variantTargetId?: string
}

export type UploadOperation = {
  built: BuiltItem
  draftIds: string[]
  isExistingItemUpdate: boolean
}

export type UploadFailureReason = 'locked' | 'published' | 'urn_taken' | 'duplicate_urn' | 'too_big' | 'generic'

export type UploadResult = {
  savedDraftIds: string[]
  failedDraftIds: string[]
  failureReason: UploadFailureReason | null
  refusal: BoundRefusal | null
}

export function findDuplicateUrns(drafts: UploadDraft[]): string[] {
  const seen = new Set<string>()
  return drafts.flatMap(draft => {
    if (!draft.urn || draft.variantTargetId) return []
    if (seen.has(draft.urn)) return [draft.id]
    seen.add(draft.urn)
    return []
  })
}

export async function planUpload(
  drafts: UploadDraft[],
  existingItems: Item[],
  { replaceByUrn = false }: { replaceByUrn?: boolean } = {}
): Promise<UploadOperation[]> {
  const operations: UploadOperation[] = []
  const builtByDraftId = new Map<string, UploadOperation>()

  for (const draft of drafts.filter(candidate => !candidate.variantTargetId)) {
    const built = await buildItem(draft)
    const existing = replaceByUrn && draft.urn ? existingItems.find(item => item.urn === draft.urn) : undefined
    const operation: UploadOperation = {
      built: existing
        ? { ...built, item: { ...built.item, id: existing.id, owner: existing.owner, createdAt: existing.createdAt } }
        : built,
      draftIds: [draft.id],
      isExistingItemUpdate: !!existing
    }
    operations.push(operation)
    builtByDraftId.set(draft.id, operation)
  }

  for (const draft of drafts.filter(candidate => !!candidate.variantTargetId)) {
    const targetOperation = builtByDraftId.get(draft.variantTargetId!)
    if (targetOperation) {
      targetOperation.built = await addRepresentationToItem(targetOperation.built, draft)
      targetOperation.draftIds.push(draft.id)
      continue
    }

    const existingItem = existingItems.find(item => item.id === draft.variantTargetId)
    if (!existingItem) {
      throw new Error(`Variant target "${draft.variantTargetId!}" is not in the batch or the collection`)
    }
    const built = await addRepresentationToItem({ item: existingItem }, draft)
    // Never replace an existing item's thumbnail when appending a representation.
    delete built.blobs[THUMBNAIL_PATH]
    operations.push({ built, draftIds: [draft.id], isExistingItemUpdate: true })
  }

  return operations
}

export async function planDraftUpload(
  draftId: string,
  drafts: UploadDraft[],
  existingItems: Item[]
): Promise<UploadOperation | null> {
  const draft = drafts.find(candidate => candidate.id === draftId)
  if (!draft) return null
  const baseId =
    draft.variantTargetId && drafts.some(c => c.id === draft.variantTargetId) ? draft.variantTargetId : null
  const group = baseId
    ? drafts.filter(candidate => candidate.id === baseId || candidate.variantTargetId === baseId)
    : [draft, ...drafts.filter(candidate => candidate.variantTargetId === draft.id)]
  const operations = await planUpload(group, existingItems)
  return operations.find(operation => operation.draftIds.includes(draftId)) ?? null
}

const URN_TAKEN_PATTERN = /belong to another item/i

function toFailureReason(error: unknown): UploadFailureReason {
  if (error instanceof BuilderServerError) {
    if (error.status === COLLECTION_LOCKED_STATUS) return 'locked'
    // builder-server answers a URN another item holds (URNAlreadyInUseError) with the same status as a published
    // collection; only its message tells them apart, and it sends no error code.
    if (error.status === ALREADY_PUBLISHED_STATUS) {
      return URN_TAKEN_PATTERN.test(error.message) ? 'urn_taken' : 'published'
    }
  }
  if (error instanceof ItemFileError) return 'too_big'
  return 'generic'
}

// Only a collection-level refusal makes the remaining operations pointless.
const ABORTING_REASONS: UploadFailureReason[] = ['locked', 'published']

async function checkOperationSize(operation: UploadOperation, measure: MeasureDeps): Promise<void> {
  assertThumbnailSize(operation.built.blobs)
  await assertItemSize(operation.built, measure)
}

export async function executeUpload(
  address: string,
  operations: UploadOperation[],
  measure: MeasureDeps = { sizeOf: fetchContentSize }
): Promise<UploadResult> {
  const savedDraftIds: string[] = []
  const failedDraftIds: string[] = []
  let failureReason: UploadFailureReason | null = null
  let refusal: BoundRefusal | null = null

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i]
    try {
      await checkOperationSize(operation, measure)
      await saveItem(address, operation.built.item, operation.built.blobs)
      savedDraftIds.push(...operation.draftIds)
    } catch (error) {
      const reason = toFailureReason(error)
      const bound = boundRefusal(error)
      const shown = failureReason === null || reason !== 'generic' || (bound !== null && refusal === null)
      if (shown) {
        failureReason = reason
        refusal = bound
      }
      failedDraftIds.push(...operation.draftIds)
      if (ABORTING_REASONS.includes(reason)) {
        for (const remaining of operations.slice(i + 1)) {
          failedDraftIds.push(...remaining.draftIds)
        }
        break
      }
    }
  }

  return { savedDraftIds, failedDraftIds, failureReason, refusal }
}
