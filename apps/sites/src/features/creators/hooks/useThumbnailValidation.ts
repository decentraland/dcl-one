import { queryOptions, useQuery } from '@tanstack/react-query'
import { useTranslation, type Translate } from '@/data/lib/creators/intl'
import { captureError } from '@/data/lib/creators/monitoring'
import {
  ValidationSeverity,
  cachedRun,
  getValidator,
  type ThumbnailSource,
  type ValidationResult
} from '@/data/lib/creators/validation'

// Blobs serialize to {} in a query key, so each one gets its own id.
const blobIds = new WeakMap<Blob, number>()
let nextBlobId = 0
function blobId(blob: Blob): number {
  let id = blobIds.get(blob)
  if (id === undefined) {
    id = nextBlobId++
    blobIds.set(blob, id)
  }
  return id
}

export function thumbnailValidationKey(source: ThumbnailSource | null) {
  if (!source) return ['thumbnail-validation', null] as const
  if (source.kind === 'item')
    return ['thumbnail-validation', 'item', source.item.contents[source.item.thumbnail] ?? null] as const
  return ['thumbnail-validation', 'blob', blobId(source.blob)] as const
}

export function thumbnailValidationQuery(source: ThumbnailSource | null, t: Translate) {
  const queryKey = thumbnailValidationKey(source)
  return queryOptions<ValidationResult>({
    queryKey,
    queryFn: ({ signal }) =>
      cachedRun(source?.kind === 'item' ? queryKey : null, () =>
        getValidator().validateThumbnail(source!, { signal })
      ).catch((error: unknown) => {
        if (signal.aborted) throw error
        captureError(error, { flow: 'thumbnail_validation' })
        return {
          issues: [
            { code: 'thumbnail', severity: ValidationSeverity.WARNING, message: t('thumbnail_modal.check_failed') }
          ]
        }
      }),
    enabled: source !== null,
    staleTime: Infinity,
    retry: false
  })
}

export function useThumbnailValidation(source: ThumbnailSource | null) {
  const { t } = useTranslation()
  return useQuery(thumbnailValidationQuery(source, t))
}
