import { privateKey, privateDomain } from '@/data/lib/creators/queryKeys'
import { useEffect } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { createCollectionForumPost, createCurationForumReply, fetchCollection } from '@/data/lib/creators/builder'
import type { Collection } from '@/data/lib/creators/collections'
import {
  markForumPostRecovered,
  postAssigneeToForum,
  postCollectionToForum,
  shouldRecoverForumPost,
  type ForumPostSource
} from '@/data/lib/creators/forumPost'
import type { Item } from '@/data/lib/creators/items'
import { profileQuery } from './useProfile'

export function postToForum(
  queryClient: QueryClient,
  address: string,
  collection: Collection,
  source: ForumPostSource
): Promise<void> {
  const key = privateKey(address, 'collection', collection.id)
  return postCollectionToForum(collection, source, {
    createPost: id => createCollectionForumPost(address, id),
    fetchForumLink: async id => (await fetchCollection(address, id)).forumLink,
    exclusive: async (lockKey, task) => {
      if (navigator.locks) await navigator.locks.request(lockKey, task)
      else await task()
    },
    onPosted: forumLink => {
      if (forumLink) queryClient.setQueryData<Collection>(key, current => current && { ...current, forumLink })
      else void queryClient.invalidateQueries({ queryKey: key })
      void queryClient.invalidateQueries(privateDomain('curation-collections'))
      void queryClient.invalidateQueries(privateDomain('collections'))
    }
  })
}

export function postAssignee(
  queryClient: QueryClient,
  address: string,
  collection: Collection,
  assignee: string | null
): Promise<void> {
  return postAssigneeToForum(collection, assignee, {
    claimedName: async curator => {
      const profile = await queryClient.fetchQuery(profileQuery(curator))
      return profile?.hasClaimedName ? profile.name : undefined
    },
    createReply: (collectionId, raw) => createCurationForumReply(address, collectionId, { raw })
  })
}

export function useForumPostRecovery(address: string | undefined, collection: Collection | undefined, items: Item[]) {
  const queryClient = useQueryClient()
  const needsPost = !!collection && shouldRecoverForumPost(collection, items, address)

  useEffect(() => {
    if (!needsPost || !address || !collection) return
    markForumPostRecovered(collection.id)
    void postToForum(queryClient, address, collection, 'recovery')
    // Keyed on the id: a refetched collection object must not post twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsPost, address, collection?.id, queryClient])
}
