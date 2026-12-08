import type { BodyShape } from '@dcl/schemas'
import type { Item, ItemType } from '../items'

export enum ValidationSeverity {
  ERROR = 'error',
  WARNING = 'warning'
}

export type ItemCheck = { item: Item; issues: ValidationIssue[] }

export type ValidationIssue = {
  code: string
  severity: ValidationSeverity
  message: string
  title?: string
  where?: string
  bodyShapes?: BodyShape[]
}

export type ModelFile = { mainFile: string; bodyShapes: BodyShape[]; contents?: string[] }

export type ValidationSource =
  | { kind: 'blob'; contents: Record<string, Blob>; mainFile: string; representations?: ModelFile[] }
  | { kind: 'item'; item: Item }

export type ThumbnailSource = { kind: 'blob'; blob: Blob } | { kind: 'item'; item: Item }

export type ValidationContext = {
  type: ItemType
  category?: string
  hides?: string[]
  loop?: boolean
}

export type ValidationResult = { issues: ValidationIssue[] }

export type ValidateOptions = { signal?: AbortSignal }

export interface ItemValidator {
  validate(source: ValidationSource, ctx: ValidationContext, opts?: ValidateOptions): Promise<ValidationResult>
  validateThumbnail(source: ThumbnailSource, opts?: ValidateOptions): Promise<ValidationResult>
}
