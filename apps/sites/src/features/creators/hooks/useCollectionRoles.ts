import { privateKey } from '@/data/lib/creators/queryKeys'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { errorCode, track } from '@/data/lib/creators/analytics'
import { sendContractTransaction, waitForTransaction, type Session } from '@/data/lib/creators/auth'
import type { Collection } from '@/data/lib/creators/collections'
import {
  buildSetRolesCall,
  diffRoles,
  getRoleAddresses,
  withRoles,
  type RoleKind
} from '@/data/lib/creators/collectionRoles'
import { getMaticChainId } from '@/data/lib/creators/publishCollection'
import { SellItemError } from '@/data/lib/creators/sales'

// Role lists saved in this tab: the builder's chain copy lags the transaction, so a refetch must not restore the old list. Keyed by wallet too.
const savedInSession = new Map<string, string[]>()
const sessionKey = (address: string, collection: Collection, kind: RoleKind) =>
  `${address.toLowerCase()}:${collection.id}:${kind}`

export function useRoleAddresses(session: Session, collection: Collection, kind: RoleKind): string[] {
  return (
    savedInSession.get(sessionKey(session.address, collection, kind)) ??
    getRoleAddresses(collection, kind, getMaticChainId())
  )
}

export type SetRolesVariables = {
  collection: Collection
  kind: RoleKind
  current: string[]
  next: string[]
  onSigned?: () => void
}

export function useSetCollectionRoles(session: Session | null) {
  const queryClient = useQueryClient()
  const chainId = getMaticChainId()
  return useMutation({
    mutationFn: async ({ collection, kind, current, next, onSigned }: SetRolesVariables): Promise<Collection> => {
      if (!session) throw new Error('Wallet disconnected')
      const call = buildSetRolesCall(collection, kind, diffRoles(current, next), chainId)
      const txHash = await sendContractTransaction(session, call)
      onSigned?.()
      const mined = await waitForTransaction(chainId, txHash)
      if (!mined) throw new SellItemError('generic', `The ${call.method} transaction reverted`)
      return withRoles(collection, kind, next, chainId)
    },
    onSuccess: (collection, { kind, next }) => {
      track(kind === 'senders' ? 'bd_collection_senders_set' : 'bd_collection_collaborators_set', {
        collection_id: collection.id,
        count: next.length
      })
      if (!session) return
      savedInSession.set(sessionKey(session.address, collection, kind), next)
      queryClient.setQueryData(privateKey(session.address, 'collection', collection.id), collection)
    },
    onError: (error, { collection, kind }) =>
      track(kind === 'senders' ? 'bd_collection_senders_set_failed' : 'bd_collection_collaborators_set_failed', {
        collection_id: collection.id,
        error: errorCode(error)
      })
  })
}
