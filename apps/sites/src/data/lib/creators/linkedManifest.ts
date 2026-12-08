import type { Item } from './items'
import { ItemFileError } from './itemFiles'
import { DEFAULT_MAPPING, getItemMapping, mappingsFromManifest, type Mapping, type Mappings } from './mappings'
import { decodeLinkedUrn, isValidUrnSuffix, type LinkedContract } from './thirdParty'

export type LinkedManifestTarget = {
  collectionUrn: string
  contract: LinkedContract | null
  updating?: Map<string, Item>
}

export type LinkedManifestFields = {
  urnSuffix: string | null
  mapping: Mapping
  keptMappings: Mappings | null
}

export function resolveLinkedManifest(
  manifest: { id?: string | null; mapping?: unknown } | undefined,
  target: LinkedManifestTarget
): LinkedManifestFields {
  const id = manifest?.id ?? undefined
  const decoded = id ? decodeLinkedUrn(id) : null
  if (id && (!decoded?.itemSuffix || !id.startsWith(`${target.collectionUrn}:`))) {
    throw new ItemFileError('linked_urn_mismatch')
  }
  if (decoded?.itemSuffix && !isValidUrnSuffix(decoded.itemSuffix)) throw new ItemFileError('linked_urn_invalid')
  const existing = target.updating && id ? target.updating.get(id) : undefined
  if (target.updating) {
    if (!id) throw new ItemFileError('bulk_edit_missing_urn')
    if (!existing) throw new ItemFileError('bulk_edit_no_match')
  }
  const urnSuffix = decoded?.itemSuffix ?? null
  // Without a linked contract there is nothing to map to: like the legacy builder, a manifest mapping is ignored.
  if (target.contract && manifest?.mapping !== undefined && manifest.mapping !== null) {
    const mappings = mappingsFromManifest(manifest.mapping, target.contract)
    const parsed = getItemMapping(mappings, target.contract)
    if (!parsed) throw new ItemFileError('linked_mapping_invalid')
    return { urnSuffix, mapping: parsed, keptMappings: null }
  }
  const kept = getItemMapping(existing?.mappings, target.contract)
  return {
    urnSuffix,
    mapping: kept ?? DEFAULT_MAPPING,
    keptMappings: kept && existing?.mappings ? existing.mappings : null
  }
}
