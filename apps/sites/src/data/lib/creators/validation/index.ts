import { localValidator } from './localValidator'
import type { ItemValidator } from './types'

export type {
  ItemCheck,
  ItemValidator,
  ModelFile,
  ThumbnailSource,
  ValidateOptions,
  ValidationContext,
  ValidationIssue,
  ValidationResult,
  ValidationSource
} from './types'
export { ValidationSeverity } from './types'
export { distinctModels, itemModels, itemValidationContext, type DistinctModel } from './models'
export { cacheKey, cachedRun, deleteCached } from './cache'
export { countIssues, getValidationStatus, hasErrors, type ValidationStatus } from './status'

let validator: ItemValidator = localValidator

export function getValidator(): ItemValidator {
  return validator
}

export function setValidator(next: ItemValidator): void {
  validator = next
}
