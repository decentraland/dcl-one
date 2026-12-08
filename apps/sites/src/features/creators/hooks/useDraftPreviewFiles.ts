import { useCallback } from 'react'
import { useQueries, type UseQueryResult } from '@tanstack/react-query'
import type { Item } from '@/data/lib/creators/items'
import { isPrivateDraft } from '@/data/lib/creators/preview'
import { useWallet } from '../store/wallet'
import { itemFileQuery } from './useItemFileSrc'

export type DraftPreviewFiles = {
  /** The model files keyed by path, once every one has been read. */
  files: Record<string, Blob> | undefined
  isPending: boolean
  isError: boolean
}

type Read = { itemId: string; path: string; hash: string | undefined }

const PENDING: DraftPreviewFiles = { files: undefined, isPending: true, isError: false }
const FAILED: DraftPreviewFiles = { files: undefined, isPending: false, isError: true }

function combine(reads: Read[], results: UseQueryResult<Blob>[]): Record<string, DraftPreviewFiles> {
  const byItem: Record<string, DraftPreviewFiles> = {}
  for (const itemId of new Set(reads.map(read => read.itemId))) {
    const own = reads.flatMap((read, i) => (read.itemId === itemId ? [{ read, result: results[i] }] : []))
    // A path without a stored file can't be drawn from memory, nor from storage.
    if (own.some(({ read, result }) => !read.hash || result.isError)) byItem[itemId] = FAILED
    else if (own.some(({ result }) => !result.isSuccess)) byItem[itemId] = PENDING
    else {
      const files = Object.fromEntries(own.map(({ read, result }) => [read.path, result.data!]))
      byItem[itemId] = { files, isPending: false, isError: false }
    }
  }
  return byItem
}

/**
 * The model files of each private draft among `items`, read signed by the session for the preview to load from
 * memory: the preview's own requests are unsigned. Each file shares its read and cache entry with the draft's
 * thumbnails (`useItemFile`).
 * @returns the reads by item id; none for a published item, or on a host whose storage serves every file to anyone
 */
export function useDraftPreviewFiles(items: Item[]): Record<string, DraftPreviewFiles> {
  const address = useWallet(state => state.session?.address)
  const reads: Read[] = items.filter(isPrivateDraft).flatMap(item =>
    [...new Set(item.data.representations.flatMap(representation => representation.contents))].map(path => ({
      itemId: item.id,
      path,
      hash: item.contents[path]
    }))
  )
  const readsKey = JSON.stringify(reads)
  // A stable combine keeps the same files objects while no read changes, so the preview isn't sent them again.
  const combineFiles = useCallback(
    (results: UseQueryResult<Blob>[]) => combine(JSON.parse(readsKey) as Read[], results),
    [readsKey]
  )
  return useQueries({
    queries: reads.map(read => itemFileQuery(address, read.hash, !!address)),
    combine: combineFiles
  })
}
