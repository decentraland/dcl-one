import type { WearableCategory } from '@dcl/schemas'
import {
  addRepresentationToItem,
  getKeptRepresentationPaths,
  withReplacedModel,
  withReplacedRepresentation,
  type BuiltItem
} from './itemFactory'
import {
  ItemFileError,
  THUMBNAIL_PATH,
  VIDEO_PATH,
  getBodyShapeTypeFromContents,
  isImageFile,
  isModelFile,
  isModelPath,
  loadItemFile
} from './itemFiles'
import {
  BODY_SHAPE_FEMALE,
  BODY_SHAPE_MALE,
  BodyShapeType,
  IMAGE_WEARABLE_METRICS,
  ItemType,
  getItemBodyShapeType,
  isSmartWearable,
  isSocialEmote,
  type Item,
  type ItemMetrics
} from './items'
import { analyzeModel } from './models'
import type { ValidationIssue } from './validation'
import { getWearableCategoryOptions, isImageWearableContents } from './wearableCategories'

export type LoadedItemModel = {
  contents: Record<string, Blob>
  model: string
  type: ItemType
  fileBodyShape: BodyShapeType | null
  isSmart: boolean
  requiredPermissions: string[]
  metrics: ItemMetrics | null
  validationIssues: ValidationIssue[]
}

export type ModelUpdateMode = 'replace_all' | 'replace_shape' | 'add_representation'

export function isBodyShapeLocked(item: Item, loaded: LoadedItemModel | null = null): boolean {
  return item.type === ItemType.EMOTE || isSmartWearable(item) || !!loaded?.isSmart
}

export function getModelUpdateMode(item: Item, bodyShape: BodyShapeType): ModelUpdateMode {
  if (bodyShape === BodyShapeType.BOTH) return 'replace_all'
  const current = getItemBodyShapeType(item)
  return current === BodyShapeType.BOTH || current === bodyShape ? 'replace_shape' : 'add_representation'
}

export function getDefaultBodyShape(item: Item, loaded: LoadedItemModel): BodyShapeType {
  if (isBodyShapeLocked(item, loaded)) return BodyShapeType.BOTH
  if (loaded.fileBodyShape === BodyShapeType.MALE || loaded.fileBodyShape === BodyShapeType.FEMALE) {
    return loaded.fileBodyShape
  }
  return getItemBodyShapeType(item) ?? BodyShapeType.BOTH
}

export async function loadModelForItem(file: File, item: Item, { linked = false } = {}): Promise<LoadedItemModel> {
  // A legacy social emote's startAnimation/outcomes point at clips of its current file and can't be edited here.
  if (isSocialEmote(item)) throw new ItemFileError('emote_social_unsupported')
  const loaded = await loadItemFile(file)
  // Linked collections hold plain wearables only, as the add-items flow enforces.
  if (linked && loaded.scene) throw new ItemFileError('linked_smart_wearable')
  const contents = { ...loaded.contents }
  delete contents[THUMBNAIL_PATH]
  const analysis = await analyzeModel(
    loaded.model,
    contents,
    item.data.category as WearableCategory | undefined,
    item.data.hides
  )
  if (analysis.type !== item.type) throw new ItemFileError('invalid_model_file_type')

  const metrics: ItemMetrics | null =
    item.type === ItemType.EMOTE
      ? { ...analysis.emoteMetrics }
      : isImageFile(loaded.model)
        ? IMAGE_WEARABLE_METRICS
        : null

  return {
    contents,
    model: loaded.model,
    type: analysis.type,
    fileBodyShape: loaded.scene ? BodyShapeType.BOTH : loaded.bodyShape,
    isSmart: !!loaded.scene,
    requiredPermissions: loaded.scene?.requiredPermissions ?? [],
    metrics,
    validationIssues: analysis.validationIssues
  }
}

function keptRepresentationPaths(item: Item, bodyShape: BodyShapeType): string[] {
  return getKeptRepresentationPaths(item, bodyShape === BodyShapeType.MALE ? BODY_SHAPE_MALE : BODY_SHAPE_FEMALE)
}

export function narrowToShape(loaded: LoadedItemModel, bodyShape: BodyShapeType): LoadedItemModel {
  if (bodyShape === BodyShapeType.BOTH || getBodyShapeTypeFromContents(loaded.contents) !== BodyShapeType.BOTH) {
    return loaded
  }
  const folder = `${bodyShape}/`
  const other = `${bodyShape === BodyShapeType.MALE ? BodyShapeType.FEMALE : BodyShapeType.MALE}/`
  const contents: Record<string, Blob> = {}
  for (const [path, blob] of Object.entries(loaded.contents)) {
    if (path.startsWith(other)) continue
    contents[path.startsWith(folder) ? path.slice(folder.length) : path] = blob
  }
  return {
    ...loaded,
    contents,
    model: Object.keys(contents).find(isModelFile) ?? Object.keys(contents).find(isModelPath) ?? loaded.model,
    fileBodyShape: bodyShape
  }
}

export function getModelUpdateError(
  loaded: LoadedItemModel,
  item: Item,
  bodyShape: BodyShapeType
): 'representation_category_mismatch' | 'invalid_representation' | null {
  if (item.type !== ItemType.WEARABLE) return null
  const mode = getModelUpdateMode(item, bodyShape)
  // A smart wearable is unisex: its scene can't live under one shape's folder.
  if (loaded.isSmart && mode !== 'replace_all') return 'invalid_representation'
  if (mode === 'add_representation') {
    const category = item.data.category
    return category && !getWearableCategoryOptions(loaded.contents).includes(category)
      ? 'representation_category_mismatch'
      : null
  }
  if (mode === 'replace_shape') {
    const kept = keptRepresentationPaths(item, bodyShape)
    const keptIsImage = isImageWearableContents(Object.fromEntries(kept.map(path => [path, 1])))
    return kept.length > 0 && isImageWearableContents(loaded.contents) !== keptIsImage
      ? 'representation_category_mismatch'
      : null
  }
  return null
}

export function needsNewCategory(loaded: LoadedItemModel, item: Item, bodyShape: BodyShapeType): boolean {
  if (item.type !== ItemType.WEARABLE || !item.data.category) return false
  if (getModelUpdateMode(item, bodyShape) === 'add_representation') return false
  return !getWearableCategoryOptions(loaded.contents).includes(item.data.category)
}

export async function buildModelUpdate(
  file: LoadedItemModel,
  item: Item,
  bodyShape: BodyShapeType,
  metrics: ItemMetrics
): Promise<BuiltItem> {
  const loaded = narrowToShape(file, bodyShape)
  const error = getModelUpdateError(loaded, item, bodyShape)
  if (error) throw new ItemFileError(error)
  const mode = getModelUpdateMode(item, bodyShape)
  const { contents, model } = loaded
  let built: BuiltItem
  if (mode === 'replace_all') {
    built = await withReplacedModel(item, {
      contents,
      model,
      bodyShape: BodyShapeType.BOTH,
      metrics,
      video: contents[VIDEO_PATH] ?? (loaded.isSmart ? undefined : null),
      requiredPermissions:
        item.type === ItemType.WEARABLE ? (loaded.isSmart ? loaded.requiredPermissions : null) : undefined
    })
  } else if (mode === 'replace_shape' && bodyShape !== BodyShapeType.BOTH) {
    built = await withReplacedRepresentation(item, bodyShape, { contents, model, metrics })
  } else {
    built = await addRepresentationToItem(
      { item },
      {
        id: item.id,
        name: item.name,
        type: item.type,
        bodyShape,
        category: item.data.category ?? '',
        rarity: item.rarity ?? '',
        contents,
        model,
        metrics,
        owner: item.owner,
        collectionId: item.collectionId ?? ''
      }
    )
  }

  // Not size-checked here: these are only the new files. The whole item, with the files it keeps, its thumbnail and
  // rarity image, is measured by the modal and re-checked by the save (lib/itemSize).
  return built
}
