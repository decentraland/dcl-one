import { ContractNetwork } from '@dcl/schemas'
import { config } from './config'
import type { Collection } from './collections'

export const THIRD_PARTY_URN_TYPE = 'collections-thirdparty'

export const LINKED_WEARABLES_DOCS_PATH = '/creator/wearables/linked-wearables/'

export type LinkedContract = { network: ContractNetwork; address: string }

export type ThirdParty = {
  id: string
  root: string
  managers: string[]
  name: string
  description: string
  isApproved: boolean
  isProgrammatic: boolean
  maxItems: string
  contracts: LinkedContract[]
  published: boolean
}

export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function getDefaultUrnSuffix(name: string): string {
  const random = Array.from({ length: 4 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${slugify(name) || 'default'}-${random}`
}

export function buildThirdPartyId(slug: string): string {
  return `urn:decentraland:${config.get('MATIC_URN_PROTOCOL')}:${THIRD_PARTY_URN_TYPE}:${slug}`
}

export function buildLinkedCollectionUrn(thirdPartyId: string, collectionSuffix: string): string {
  return `${thirdPartyId}:${collectionSuffix}`
}

export function buildLinkedItemUrn(collectionUrn: string, itemSuffix: string): string {
  return `${collectionUrn}:${itemSuffix}`
}

export type DecodedLinkedUrn = {
  thirdPartyId: string
  collectionSuffix: string
  itemSuffix?: string
}

export function decodeLinkedUrn(urn: string | undefined): DecodedLinkedUrn | null {
  if (!urn) return null
  const parts = urn.split(':')
  if (parts.length < 6 || parts.length > 7 || parts[3] !== THIRD_PARTY_URN_TYPE) return null
  if (parts.some(part => part.length === 0)) return null
  return {
    thirdPartyId: parts.slice(0, 5).join(':'),
    collectionSuffix: parts[5],
    ...(parts.length === 7 ? { itemSuffix: parts[6] } : {})
  }
}

export function getThirdPartyId(collection: Pick<Collection, 'urn'>): string | undefined {
  return decodeLinkedUrn(collection.urn)?.thirdPartyId
}

// URN segments may not contain ':' nor whitespace; builder-server's matcher is `[^:|\s]+`.
const URN_SEGMENT = /^[^:|\s]+$/

export function isValidUrnSuffix(suffix: string): boolean {
  return URN_SEGMENT.test(suffix)
}

export function isThirdPartyManager(thirdParty: Pick<ThirdParty, 'managers'>, address: string | undefined): boolean {
  if (!address) return false
  return thirdParty.managers.some(manager => manager.toLowerCase() === address.toLowerCase())
}

export function canViewLinkedCollection(
  collection: Pick<Collection, 'isPublished'>,
  thirdParty: Pick<ThirdParty, 'managers'>,
  address: string | undefined
): boolean {
  return !!address && (collection.isPublished || isThirdPartyManager(thirdParty, address))
}

export function isSameContract(a: LinkedContract, b: LinkedContract): boolean {
  return a.network === b.network && a.address.toLowerCase() === b.address.toLowerCase()
}

export function withContractReplaced(
  contracts: LinkedContract[],
  replaced: (LinkedContract | null)[],
  to: LinkedContract
): LinkedContract[] {
  const kept = contracts.filter(
    contract => !replaced.some(old => old && !isSameContract(old, to) && isSameContract(contract, old))
  )
  return kept.some(contract => isSameContract(contract, to)) ? kept : [...kept, to]
}

export const REGISTRY_NETWORKS = new Set<string>(Object.values(ContractNetwork))

export function contractsFromRawMetadata(raw: string | undefined): LinkedContract[] {
  // Contracts are the last segment and never contain ':', so a ':' inside a legacy description is harmless.
  const parts = (raw ?? '').split(':')
  if (parts.length < 5) return []
  const entries = parts[parts.length - 1].split(';')
  const contracts = entries.flatMap(entry => {
    const [network, address] = entry.split('-')
    return network && address && REGISTRY_NETWORKS.has(network) && /^0x[0-9a-fA-F]{40}$/.test(address)
      ? [{ network: network as ContractNetwork, address: address.toLowerCase() }]
      : []
  })
  // No readable entry is description text on a record without contracts. A partly readable segment is a record this
  // code must not rewrite, or the unreadable sibling would be dropped from the chain.
  if (contracts.length > 0 && contracts.length < entries.length) {
    throw new Error('Registry record lists a contract entry that could not be parsed')
  }
  return contracts
}

export function toRawMetadata(thirdParty: Pick<ThirdParty, 'name' | 'description' | 'contracts'>): string {
  const contracts = thirdParty.contracts.map(contract => `${contract.network}-${contract.address}`).join(';')
  return `tp:1:${thirdParty.name}:${thirdParty.description}${contracts ? `:${contracts}` : ''}`
}

export const LINKED_CONTRACT_CHAIN_IDS: Partial<Record<ContractNetwork, number>> = {
  mainnet: 1,
  matic: 137,
  sepolia: 11155111,
  amoy: 80002
}

const TESTNETS = new Set(['sepolia', 'amoy'])

export function getLinkedContractNetworks(isProduction: boolean): ContractNetwork[] {
  return (Object.keys(LINKED_CONTRACT_CHAIN_IDS) as ContractNetwork[]).filter(
    network => !isProduction || !TESTNETS.has(network)
  )
}

export const LINKED_COLLECTION_NAME_MAX_LENGTH = 42

export type LinkedCollectionNameError = 'empty' | 'too_long' | 'invalid_character'

export function validateLinkedCollectionName(name: string): LinkedCollectionNameError | null {
  const trimmed = name.trim()
  if (!trimmed) return 'empty'
  if (trimmed.length > LINKED_COLLECTION_NAME_MAX_LENGTH) return 'too_long'
  if (trimmed.includes(':')) return 'invalid_character'
  return null
}

export function buildNewLinkedCollection(
  name: string,
  owner: string,
  contract: LinkedContract,
  thirdPartySlug = getDefaultUrnSuffix(name)
): Collection {
  const now = Date.now()
  const id = crypto.randomUUID()
  return {
    id,
    name,
    owner,
    urn: buildLinkedCollectionUrn(buildThirdPartyId(thirdPartySlug), id),
    isPublished: false,
    isApproved: false,
    itemCount: 0,
    minters: [],
    managers: [],
    linkedContractAddress: contract.address.toLowerCase(),
    linkedContractNetwork: contract.network,
    createdAt: now,
    updatedAt: now
  }
}

export function withCollectionUrnSuffix(collection: Collection, suffix: string): Collection {
  const decoded = decodeLinkedUrn(collection.urn)
  if (!decoded) throw new Error(`Collection ${collection.id} is not a linked collection`)
  return { ...collection, urn: buildLinkedCollectionUrn(decoded.thirdPartyId, suffix) }
}

// The exact error data builder-server answers when the linked contract already belongs to another collection.
export const LINKED_CONTRACT_IN_USE_ERROR = 'linkedContract_linkedNetwork_thirdPartyId_unique'
