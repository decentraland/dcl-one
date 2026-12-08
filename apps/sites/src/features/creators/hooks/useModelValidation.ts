import { queryOptions, useQuery } from '@tanstack/react-query'
import { useTranslation, type Translate } from '@/data/lib/creators/intl'
import { captureError } from '@/data/lib/creators/monitoring'
import {
  ValidationSeverity,
  cachedRun,
  getValidator,
  itemModels,
  type ValidationContext,
  type ValidationResult,
  type ValidationSource
} from '@/data/lib/creators/validation'

function sourceKey(source: ValidationSource, blobId: string | undefined): unknown {
  if (source.kind === 'blob') return ['blob', blobId ?? source.mainFile]
  const { contents } = source.item
  return [
    'item',
    itemModels(source.item).map(model => [
      contents[model.mainFile] ?? null,
      model.audio.map(path => contents[path] ?? null).sort(),
      [...model.bodyShapes].sort()
    ])
  ]
}

export function modelValidationKey(source: ValidationSource | null, ctx: ValidationContext, blobId?: string) {
  return [
    'model-validation',
    source ? sourceKey(source, blobId) : null,
    ctx.type,
    ctx.category ?? null,
    [...(ctx.hides ?? [])].sort(),
    ctx.loop ?? null
  ] as const
}

export function modelValidationQuery(
  source: ValidationSource | null,
  ctx: ValidationContext,
  t: Translate,
  blobId?: string
) {
  const queryKey = modelValidationKey(source, ctx, blobId)
  return queryOptions<ValidationResult>({
    queryKey,
    queryFn: ({ signal }) =>
      cachedRun(source?.kind === 'item' ? queryKey : null, () =>
        getValidator().validate(source!, ctx, { signal })
      ).catch((error: unknown) => {
        if (signal.aborted) throw error
        captureError(error, { flow: 'model_validation' })
        return {
          issues: [
            { code: 'model', severity: ValidationSeverity.WARNING, message: t('item_editor.validation.check_failed') }
          ]
        }
      }),
    enabled: source !== null,
    staleTime: Infinity,
    retry: false
  })
}

export function useModelValidation(
  source: ValidationSource | null,
  ctx: ValidationContext,
  blobId?: string
) {
  const { t } = useTranslation()
  return useQuery(modelValidationQuery(source, ctx, t, blobId))
}
