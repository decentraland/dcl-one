import { createStore } from '@/data/lib/creators/store'

type PublishSyncState = {
  syncing: ReadonlySet<string>
  start: (collectionId: string) => void
  end: (collectionId: string) => void
}

export const usePublishSyncStore = createStore<PublishSyncState>(set => ({
  syncing: new Set(),
  start: collectionId => set(state => ({ syncing: new Set(state.syncing).add(collectionId) })),
  end: collectionId =>
    set(state => {
      const syncing = new Set(state.syncing)
      syncing.delete(collectionId)
      return { syncing }
    })
}))

export const isPublishSyncing = (collectionId: string) => usePublishSyncStore.getState().syncing.has(collectionId)

export function usePublishInFlight(collectionId: string | undefined): boolean {
  return usePublishSyncStore(state => !!collectionId && state.syncing.has(collectionId))
}
