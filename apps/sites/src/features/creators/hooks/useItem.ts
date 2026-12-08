import { privateDomain } from '@/data/lib/creators/queryKeys'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Entity } from '@dcl/schemas'
import { errorCode, track } from '@/data/lib/creators/analytics'
import { saveItem } from '@/data/lib/creators/builder'
import { fetchCatalystContent } from '@/data/lib/creators/catalyst'
import { buildResetItem } from '@/data/lib/creators/itemSync'
import type { Item } from '@/data/lib/creators/items'
import { invalidateCollectionItems } from './usePublishCollection'

export function useMoveItem(address: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ item, collectionId }: { item: Item; collectionId: string }) => {
      if (!address) throw new Error('Wallet disconnected')
      return saveItem(address, { ...item, collectionId }, {})
    },
    onSuccess: (_, { item, collectionId }) => {
      track('bd_item_moved', { item_id: item.id, collection_id: collectionId })
      void queryClient.invalidateQueries(privateDomain('collection-items-all'))
      void queryClient.invalidateQueries(privateDomain('collection'))
      void queryClient.invalidateQueries(privateDomain('collections'))
    },
    onError: (error, { item }) => track('bd_item_move_failed', { item_id: item.id, error: errorCode(error) })
  })
}

export function useResetItem(address: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ item, entity }: { item: Item; entity: Entity }) => {
      if (!address) throw new Error('Wallet disconnected')
      const reset = buildResetItem(item, entity)
      // Re-upload the deployed files only: the video and anything else the Catalyst never received is
      // already in builder storage under its hash.
      const entries = await Promise.all(
        (entity.content ?? []).map(async ({ file, hash }) => [file, await fetchCatalystContent(hash)] as const)
      )
      return saveItem(address, reset, Object.fromEntries(entries))
    },
    onSuccess: item => {
      track('bd_item_changes_reset', { item_id: item.id })
      if (item.collectionId) invalidateCollectionItems(queryClient, item.collectionId)
      void queryClient.invalidateQueries({ queryKey: ['item-entities'] })
    },
    onError: (error, { item }) => track('bd_item_changes_reset_failed', { item_id: item.id, error: errorCode(error) })
  })
}
