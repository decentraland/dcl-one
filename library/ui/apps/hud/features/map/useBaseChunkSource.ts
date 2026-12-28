// Where the map's base chunks are read from (explorer-core's satelliteTiles `BaseChunks`): the host's own tile source when
// its manifest names a set, else the community's chunks. The first answer waits for that manifest.

import { useMemo, useSyncExternalStore } from 'react'
import { baseChunksForHost, type BaseChunkSource } from '@explorer-core/features/map/satelliteTiles'

export function useBaseChunkSource(): BaseChunkSource {
  const store = useMemo(() => baseChunksForHost(), [])
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}
