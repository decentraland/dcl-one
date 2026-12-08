import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueries, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query'
import { fetchContent, fetchContentSize } from '@/data/lib/creators/builder'
import { buildMissingImage, catalystImageDeps, type ImageDeps } from '@/data/lib/creators/catalystEntity'
import { ItemFileError } from '@/data/lib/creators/itemFiles'
import {
  MAX_CONCURRENT_MEASUREMENTS,
  MEASUREMENT_TIMEOUT_MS,
  measureItem,
  measureItemBytes,
  type ItemSize,
  type MeasurableItem,
  type MeasureDeps
} from '@/data/lib/creators/itemSize'
import type { Item } from '@/data/lib/creators/items'
import { createLimiter } from '@/data/lib/creators/limiter'
import { captureError } from '@/data/lib/creators/monitoring'

const CONTENT_SIZE = 'content-size'
const contentSizeKey = (hash: string) => [CONTENT_SIZE, hash] as const

const limited = createLimiter(MAX_CONCURRENT_MEASUREMENTS)

export function itemSizeDeps(
  queryClient: QueryClient,
  { timeoutMs = MEASUREMENT_TIMEOUT_MS }: { timeoutMs?: number } = {}
): MeasureDeps {
  queryClient.setQueryDefaults([CONTENT_SIZE], { staleTime: Infinity, gcTime: Infinity })
  const imageDeps: ImageDeps = {
    ...catalystImageDeps,
    fetchContent: hash => limited(() => fetchContent(hash, AbortSignal.timeout(timeoutMs)))
  }
  return {
    sizeOf: hash =>
      queryClient.fetchQuery({
        queryKey: contentSizeKey(hash),
        queryFn: () => limited(() => fetchContentSize(hash, AbortSignal.timeout(timeoutMs))),
        retry: false
      }),
    remember: (hash, bytes) => queryClient.setQueryData(contentSizeKey(hash), bytes),
    imageOf: item => (item.contents[item.thumbnail] ? buildMissingImage(item, imageDeps) : Promise.resolve(null))
  }
}

export function useItemSizeDeps(): MeasureDeps {
  const queryClient = useQueryClient()
  return useMemo(() => itemSizeDeps(queryClient), [queryClient])
}

const sameInputs = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

export function useMeasuredBytes(
  build: (() => Promise<MeasurableItem | null>) | null,
  inputs: readonly unknown[],
  flow: string
): number | null {
  const deps = useItemSizeDeps()
  const [current, setCurrent] = useState(inputs)
  if (!sameInputs(current, inputs)) setCurrent(inputs)
  const buildRef = useRef(build)
  useEffect(() => {
    buildRef.current = build
  })
  const enabled = build !== null
  const [result, setResult] = useState<{ inputs: readonly unknown[]; bytes: number | null } | null>(null)

  useEffect(() => {
    const run = buildRef.current
    if (!run) return
    let cancelled = false
    void run()
      .then(built => (built ? measureItemBytes(built, deps) : null))
      .catch((error: unknown) => {
        if (!(error instanceof ItemFileError)) captureError(error, { flow, step: 'measure_size' })
        return null
      })
      .then(bytes => {
        if (!cancelled) setResult({ inputs: current, bytes })
      })
    return () => {
      cancelled = true
    }
  }, [current, enabled, deps, flow])

  return enabled && result?.inputs === current ? result.bytes : null
}

const itemSizeKey = (item: Item) =>
  [
    'item-size',
    item.id,
    item.type,
    item.data.category ?? null,
    item.rarity ?? null,
    item.thumbnail,
    Object.entries(item.contents).sort(([a], [b]) => a.localeCompare(b))
  ] as const

export type ItemSizes = {
  sizes: Map<string, ItemSize>
  unknown: Set<string>
  isMeasuring: boolean
  remeasure: (item: Item) => Promise<void>
}

export function useCatalystItemSizes(items: Item[], { enabled = true }: { enabled?: boolean } = {}): ItemSizes {
  const queryClient = useQueryClient()
  const deps = useItemSizeDeps()
  const queries = useMemo(
    () =>
      items.map(item => ({
        queryKey: itemSizeKey(item),
        queryFn: () =>
          measureItem({ item }, deps).catch((error: unknown) => {
            captureError(error, { flow: 'item_size', itemId: item.id })
            throw error
          }),
        enabled,
        staleTime: Infinity,
        retry: false
      })),
    [items, deps, enabled]
  )
  const remeasure = useCallback(
    (item: Item) => queryClient.refetchQueries({ queryKey: itemSizeKey(item), exact: true }),
    [queryClient]
  )
  const combine = useCallback(
    (results: UseQueryResult<ItemSize>[]): ItemSizes => {
      const sizes = new Map<string, ItemSize>()
      const unknown = new Set<string>()
      results.forEach((result, index) => {
        const id = items[index]?.id
        if (!id) return
        if (result.data) sizes.set(id, result.data)
        else if (result.isError) unknown.add(id)
      })
      return { sizes, unknown, isMeasuring: enabled && results.some(result => result.isPending), remeasure }
    },
    [items, enabled, remeasure]
  )
  return useQueries({ queries, combine })
}
