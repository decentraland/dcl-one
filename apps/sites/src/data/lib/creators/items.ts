import {
  CollectionDisplayStatus,
  canManageCollectionItems,
  canSellCollectionItems,
  hasBeenApproved,
  isCollectionLocked,
  type Collection
} from './collections'
import type { Mappings, SpringBonesData } from '@dcl/schemas'
import type { ItemListing } from './listings'
import { getRarityMaxSupply } from './rarities'

export enum ItemType {
  WEARABLE = 'wearable',
  EMOTE = 'emote'
}

export enum BodyShapeType {
  BOTH = 'both',
  MALE = 'male',
  FEMALE = 'female'
}

export const BODY_SHAPE_MALE = 'urn:decentraland:off-chain:base-avatars:BaseMale'
export const BODY_SHAPE_FEMALE = 'urn:decentraland:off-chain:base-avatars:BaseFemale'

export const VIDEO_PATH = 'video.mp4'
export const IMAGE_PATH = 'image.png'

export type ItemRepresentation = {
  bodyShapes: string[]
  mainFile: string
  contents: string[]
  overrideHides?: string[]
  overrideReplaces?: string[]
}

export type ItemData = {
  category?: string
  representations: ItemRepresentation[]
  hides?: string[]
  replaces?: string[]
  removesDefaultHiding?: string[]
  tags?: string[]
  blockVrmExport?: boolean
  outlineCompatible?: boolean
  requiredPermissions?: string[]
  springBones?: SpringBonesData | null
  loop?: boolean
  startAnimation?: unknown
  outcomes?: unknown[]
  randomizeOutcomes?: boolean
}

export type ItemMetrics = {
  triangles?: number
  materials?: number
  textures?: number
  meshes?: number
  bodies?: number
  entities?: number
  sequences?: number
  duration?: number
  frames?: number
  fps?: number
  props?: number
  additionalArmatures?: number
}

/**
 * Metrics with no geometry: what a read of the preview's model-less boot scene reports (Babylon keeps one empty
 * mesh there, so meshes alone can't tell it from a real model).
 */
export function hasEmptyModelMetrics(metrics: ItemMetrics): boolean {
  return !metrics.triangles && !metrics.materials && !metrics.textures
}

export const IMAGE_WEARABLE_METRICS: ItemMetrics = {
  triangles: 100,
  materials: 1,
  textures: 1,
  meshes: 1,
  bodies: 1,
  entities: 1
}

export type Item = {
  id: string
  name: string
  description: string
  thumbnail: string
  video?: string
  urn?: string
  owner: string
  collectionId?: string
  price?: string
  beneficiary?: string
  rarity?: string
  utility?: string
  totalSupply?: number
  tokenId?: string
  currentContentHash?: string
  blockchainContentHash?: string
  isPublished: boolean
  isApproved: boolean
  inCatalyst: boolean
  mappings?: Mappings | null
  isMappingComplete?: boolean
  catalystContentHash?: string
  type: ItemType
  data: ItemData
  metrics?: ItemMetrics
  contents: Record<string, string>
  createdAt: number
  updatedAt: number
}

function getBodyShapes(item: Item): string[] {
  const bodyShapes = new Set<string>()
  for (const representation of item.data.representations) {
    for (const bodyShape of representation.bodyShapes) bodyShapes.add(bodyShape)
  }
  return Array.from(bodyShapes)
}

export function getItemBodyShapeType(item: Item): BodyShapeType | null {
  const bodyShapes = getBodyShapes(item)
  const hasMale = bodyShapes.includes(BODY_SHAPE_MALE)
  const hasFemale = bodyShapes.includes(BODY_SHAPE_FEMALE)
  if (hasMale && hasFemale) return BodyShapeType.BOTH
  if (hasMale) return BodyShapeType.MALE
  if (hasFemale) return BodyShapeType.FEMALE
  return null
}

export function getMissingBodyShapeType(item: Item): BodyShapeType.MALE | BodyShapeType.FEMALE | null {
  const bodyShapeType = getItemBodyShapeType(item)
  if (bodyShapeType === BodyShapeType.MALE) return BodyShapeType.FEMALE
  if (bodyShapeType === BodyShapeType.FEMALE) return BodyShapeType.MALE
  return null
}

export type ItemSales = {
  minted: number
  maxSupply: number
}

export function getItemSales(item: Item): ItemSales | undefined {
  const maxSupply = getRarityMaxSupply(item.rarity)
  if (maxSupply === undefined) return undefined
  return { minted: Math.min(item.totalSupply ?? 0, maxSupply), maxSupply }
}

export function getItemDisplayStatus(item: Item): CollectionDisplayStatus {
  if (!item.isPublished) return CollectionDisplayStatus.DRAFT
  return item.isApproved ? CollectionDisplayStatus.PUBLISHED : CollectionDisplayStatus.UNDER_REVIEW
}

// On-chain metadata string, byte-identical to the legacy builder's getMetadata (modules/item/utils.ts):
// version:type:name:description:category:bodyShapes, plus loop/props/outcome suffixes for emotes.
// It feeds the collection initialize calldata, which the server hashes into the contract address.
export function getItemMetadata(item: Item): string {
  const category = item.data.category
  if (!category) throw new Error(`Item "${item.id}" has no category`)
  const bodyShapeTypes = getBodyShapes(item)
    .map(urn => urn.split(':').pop())
    .join(',')
  const base = `1:${getItemMetadataType(item)}:${item.name}:${item.description}:${category}:${bodyShapeTypes}`
  if (item.type !== ItemType.EMOTE) return base
  const additionalProperties = getEmoteAdditionalProperties(item)
  const outcomeType = getEmoteOutcomeType(item)
  return `${base}:${item.data.loop ? 1 : 0}${additionalProperties ? `:${additionalProperties}` : ''}${
    outcomeType ? `:${outcomeType}` : ''
  }`
}

export function isSceneCodeFile(path: string): boolean {
  return path.toLowerCase().endsWith('.js')
}

export function hasSceneCode(contents: Record<string, unknown>): boolean {
  return Object.keys(contents).some(isSceneCodeFile)
}

export function isSmartWearable(item: Item): boolean {
  return item.type === ItemType.WEARABLE && hasSceneCode(item.contents)
}

export function isSocialEmote(item: Item): boolean {
  return item.type === ItemType.EMOTE && (!!item.metrics?.additionalArmatures || item.data.startAnimation !== undefined)
}

export function isMissingSmartWearableVideo(item: Item): boolean {
  return isSmartWearable(item) && !(VIDEO_PATH in item.contents)
}

function getItemMetadataType(item: Item): 'w' | 'sw' | 'e' {
  if (item.type === ItemType.EMOTE) return 'e'
  return isSmartWearable(item) ? 'sw' : 'w'
}

function getEmoteAdditionalProperties(item: Item): string {
  let properties = ''
  if (Object.keys(item.contents).some(content => content.includes('.mp3'))) properties += 's'
  if ((item.metrics?.props ?? 0) > 0) properties += 'g'
  return properties
}

function getEmoteOutcomeType(item: Item): string {
  const { outcomes, randomizeOutcomes } = item.data
  if (!outcomes || outcomes.length === 0) return ''
  if (outcomes.length === 1) return 'so'
  return randomizeOutcomes ? 'ro' : 'mo'
}

/**
 * Whoever manages the collection may edit, move, reset or delete its items. Having created the item grants
 * nothing on its own: builder-server rejects edits from a creator who no longer holds a role on the collection.
 */
export function canManageItem(collection: Collection, _item: Item, address: string | undefined): boolean {
  return canManageCollectionItems(collection, address)
}

export function canEditItemDetails(collection: Collection, item: Item, address: string | undefined): boolean {
  return canManageItem(collection, item, address) && !isCollectionLocked(collection)
}

export function canDeleteItem(collection: Collection, address: string | undefined): boolean {
  if (!address || collection.isPublished || isCollectionLocked(collection)) return false
  return collection.owner.toLowerCase() === address.toLowerCase()
}

export function canEditItemPrice(
  collection: Collection,
  item: Item,
  listing: ItemListing | null | undefined,
  address: string | undefined
): listing is ItemListing & { tradeId: string } {
  if (!listing?.tradeId || !hasBeenApproved(collection)) return false
  if (!canSellCollectionItems(collection, address)) return false
  const sales = getItemSales(item)
  return !(sales && sales.minted >= sales.maxSupply)
}

/**
 * `item.video` is the hash curation last approved. A save replaces it directly until the item is approved; after
 * that only `contents['video.mp4']` moves, so the item reads as changed and goes through review (builder-server
 * copies the hash over on approval).
 */
export function tracksVideoOnSave(item: Item): boolean {
  return !item.isPublished || !item.isApproved
}
