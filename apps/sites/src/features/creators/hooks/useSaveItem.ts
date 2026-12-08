import { useMutation, useQueryClient } from '@tanstack/react-query'
import { errorCode, track } from '@/data/lib/creators/analytics'
import { captureError } from '@/data/lib/creators/monitoring'
import { fetchContent, saveItem } from '@/data/lib/creators/builder'
import { withCatalystImageForRarity, withThumbnail, type BuiltItem } from '@/data/lib/creators/itemFactory'
import { IMAGE_PATH } from '@/data/lib/creators/itemFiles'
import { changesItemSize, guardItemSize, isItemTooBigError } from '@/data/lib/creators/itemSize'
import type { Item } from '@/data/lib/creators/items'
import { useNotifications } from '@/data/lib/creators/notifications'
import { useTranslation } from '@/data/lib/creators/intl'
import { useItemSizeDeps } from './useItemSize'
import { invalidateCollectionItems } from './usePublishCollection'

export type SaveItemVariables = Partial<BuiltItem> & {
  item: Item
  thumbnail?: Blob
  imageStale?: boolean
  previousVideo?: string
  previous?: Item
  background?: boolean
}

export function wasImageRefreshSkipped(variables: SaveItemVariables, built: BuiltItem): boolean {
  return !!variables.imageStale && !variables.thumbnail && !built.blobs[IMAGE_PATH]
}

export async function fetchStoredThumbnail(item: Item): Promise<Blob | null> {
  const hash = item.contents[item.thumbnail]
  if (!hash) return null
  try {
    return await fetchContent(hash)
  } catch (error) {
    captureError(error, { flow: 'save-item', itemId: item.id })
    return null
  }
}

export async function buildSaveItem({ item, blobs, thumbnail, imageStale }: SaveItemVariables): Promise<BuiltItem> {
  if (thumbnail) return withThumbnail(item, thumbnail)
  const stored = imageStale ? await fetchStoredThumbnail(item) : null
  if (stored) return withCatalystImageForRarity(item, stored)
  return { item, blobs: blobs ?? {} }
}

export function useSaveItem(address: string | undefined) {
  const queryClient = useQueryClient()
  const { t } = useTranslation()
  const showToast = useNotifications(state => state.showToast)
  const sizeDeps = useItemSizeDeps()
  return useMutation({
    mutationFn: async (variables: SaveItemVariables) => {
      if (!address) throw new Error('Wallet disconnected')
      const built = await buildSaveItem(variables)
      if (changesItemSize(built, variables.previous)) await guardItemSize(built, sizeDeps, 'save-item')
      if (wasImageRefreshSkipped(variables, built)) showToast(t('item_editor.image_refresh_skipped'), { type: 'warn' })
      return saveItem(address, built.item, built.blobs, { previousVideo: variables.previousVideo })
    },
    onSuccess: (item, { background }) => {
      if (!background) track('bd_item_editor_saved', { item_id: item.id })
      if (item.collectionId) invalidateCollectionItems(queryClient, item.collectionId)
    },
    onError: (error, { item, background }) => {
      if (background) return
      track('bd_item_editor_save_failed', {
        item_id: item.id,
        error: isItemTooBigError(error) ? 'size_exceeded' : errorCode(error)
      })
    }
  })
}
