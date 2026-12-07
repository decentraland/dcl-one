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

const NO_READ: DraftPreviewFiles = { files: undefined, isPending: false, isError: false }

function combine(paths: string[], results: UseQueryResult<Blob>[]): DraftPreviewFiles {
  if (results.some(result => result.isError)) return { files: undefined, isPending: false, isError: true }
  if (results.some(result => !result.isSuccess)) return { files: undefined, isPending: true, isError: false }
  const files = Object.fromEntries(paths.map((path, i) => [path, results[i].data!]))
  return { files, isPending: false, isError: false }
}

/**
 * A private draft's model files, read signed by the session for the preview to load from memory: the preview's own
 * requests are unsigned. Each file shares its read and cache entry with the draft's thumbnails (`useItemFile`).
 * @returns no files and no read for a published item, or on a host whose storage serves every file to anyone
 */
export function useDraftPreviewFiles(item: Item | null): DraftPreviewFiles {
  const address = useWallet(state => state.session?.address)
  const needsRead = !!item && isPrivateDraft(item)
  const paths = needsRead
    ? [...new Set(item.data.representations.flatMap(representation => representation.contents))]
    : []
  const hashes = paths.map(path => item?.contents[path])
  const pathsKey = JSON.stringify(paths)
  // A stable combine keeps the same files object while no read changes, so the preview isn't sent it again.
  const combineFiles = useCallback(
    (results: UseQueryResult<Blob>[]) => combine(JSON.parse(pathsKey) as string[], results),
    [pathsKey]
  )
  const state = useQueries({
    queries: hashes.map(hash => itemFileQuery(address, hash, !!address)),
    combine: combineFiles
  })
  if (!needsRead) return NO_READ
  // A path without a stored file can't be drawn from memory, nor from storage.
  if (hashes.some(hash => !hash)) return { files: undefined, isPending: false, isError: true }
  return state
}
