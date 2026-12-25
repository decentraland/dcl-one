import { useCallback, useRef } from 'react'
import type { GalleryPhoto } from '@explorer-core/engine/protocol'
import type { ReelWrite } from '../session/useEngineSession'
import type { ReelList } from './useReelList'
import { track } from '@explorer-core/lib/analytics'
import { REEL_MESSAGES, confirmReelDelete, reelToast } from './reelActions'

// How many visibility writes a batch has out at once.
const PUBLIC_BATCH = 4

export interface ReelWrites {
  setPublic: (id: string, isPublic: boolean) => Promise<ReelWrite>
  remove: (id: string) => Promise<ReelWrite>
}

interface OwnReelActions {
  /** Resolves whether the service took the change. */
  setPublic: (photo: GalleryPhoto, isPublic: boolean) => Promise<boolean>
  /** The same for several photos, a few at a time, with one notice for them all. Resolves the photos refused. */
  setPublicMany: (photos: GalleryPhoto[], isPublic: boolean) => Promise<GalleryPhoto[]>
  /** Asks first; resolves whether the photo was deleted. */
  remove: (photo: GalleryPhoto) => Promise<boolean>
}

/** `publicOnly`: the list holds only public photos (a passport). A photo made private leaves it at
 *  once and comes back if the write fails, and a delete's storage counts, which include private
 *  photos, are not the list's total. */
export function useOwnReelActions(
  writes: ReelWrites,
  list: Pick<ReelList, 'remove' | 'restore' | 'setPublic' | 'setStorage'>,
  { publicOnly = false }: { publicOnly?: boolean } = {}
): OwnReelActions {
  const { setPublic: write, remove: del } = writes
  const { remove: drop, restore, setPublic: mark, setStorage } = list

  // A photo's writes go one at a time, so the service takes them in the order asked.
  const lastWrite = useRef(new Map<string, Promise<boolean>>())
  const writePublic = useCallback(
    (photo: GalleryPhoto, isPublic: boolean, quiet: boolean): Promise<boolean> => {
      const at = publicOnly && !isPublic ? drop(photo.id) : -1
      const run = async (): Promise<boolean> => {
        const r = await write(photo.id, isPublic)
        if (!r.ok) {
          if (at >= 0) restore(photo, at)
          if (!quiet) reelToast(REEL_MESSAGES.failure, 'error')
          return false
        }
        mark(photo.id, isPublic)
        if (!quiet) reelToast(REEL_MESSAGES.updated)
        return true
      }
      const writes = lastWrite.current
      const result = (writes.get(photo.id) ?? Promise.resolve(true)).then(run, run)
      writes.set(photo.id, result)
      const done = (): void => {
        if (writes.get(photo.id) === result) writes.delete(photo.id)
      }
      void result.then(done, done)
      return result
    },
    [publicOnly, write, drop, restore, mark]
  )
  const setPublic = useCallback((photo: GalleryPhoto, isPublic: boolean) => writePublic(photo, isPublic, false), [writePublic])
  const setPublicMany = useCallback(
    async (photos: GalleryPhoto[], isPublic: boolean): Promise<GalleryPhoto[]> => {
      const refused: GalleryPhoto[] = []
      for (let i = 0; i < photos.length; i += PUBLIC_BATCH) {
        const chunk = photos.slice(i, i + PUBLIC_BATCH)
        const taken = await Promise.all(chunk.map((p) => writePublic(p, isPublic, true)))
        chunk.forEach((p, k) => {
          if (!taken[k]) refused.push(p)
        })
      }
      if (refused.length > 0) reelToast(REEL_MESSAGES.updateFailed(refused.length), 'error')
      else if (photos.length > 0) reelToast(photos.length === 1 ? REEL_MESSAGES.updated : REEL_MESSAGES.updatedMany(photos.length))
      return refused
    },
    [writePublic]
  )

  const remove = useCallback(
    async (photo: GalleryPhoto): Promise<boolean> => {
      if (!(await confirmReelDelete())) return false
      const r = await del(photo.id)
      if (!r.ok) {
        reelToast(REEL_MESSAGES.failure, 'error')
        return false
      }
      drop(photo.id)
      track('delete_photo')
      if (!publicOnly && r.current != null && r.max != null) setStorage(r.current, r.max)
      reelToast(REEL_MESSAGES.deleted)
      return true
    },
    [publicOnly, del, drop, setStorage]
  )

  return { setPublic, setPublicMany, remove }
}
