import { currentSession, signedFetch } from '../auth'
import { getDeployedFileUrl } from '../catalyst'
import type { Item } from '../items'
import { BuilderServerError, baseUrl } from './transport'

export const getContentsStorageUrl = (hash = '') => `${baseUrl()}/storage/contents/${hash}`

const CONTENT_HASH = /^(?:Qm|ba)[A-Za-z0-9]{1,126}$/

const assertContentHash = (hash: string) => {
  if (!CONTENT_HASH.test(hash)) throw new BuilderServerError(`Not a content hash: ${hash}`, 0)
}

/** The Builder drops an approved file once a save stops naming it; the content server still holds it. */
const readStored = async (hash: string, signal?: AbortSignal) => {
  assertContentHash(hash)
  const init: RequestInit = { signal, cache: 'no-store' }
  const stored = await signedFetch(currentSession()?.address, baseUrl(), `/storage/contents/${hash}`, init)
  if (stored.status !== 404) return stored
  const deployed = await fetch(getDeployedFileUrl(hash), init).catch(() => null)
  const [answer, unused] = deployed?.ok ? [deployed, stored] : [stored, deployed]
  await unused?.body?.cancel()
  return answer
}

/**
 * A stored file's size in bytes, read signed by the session so a draft's private file counts too. It reads the
 * headers of a GET and cancels it before the body downloads; a response that doesn't say its length is read to the
 * end instead, since item sizes are enforced with this and a 0 would let an item through. `signal` (a timeout)
 * cancels the request and the body read.
 */
export async function fetchContentSize(hash: string, signal?: AbortSignal): Promise<number> {
  const controller = new AbortController()
  const cancel = () => controller.abort(signal?.reason)
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const response = await readStored(hash, controller.signal)
    const length = Number(response.headers.get('content-length'))
    if (!response.ok || length > 0) controller.abort()
    if (!response.ok) throw new BuilderServerError(`Could not read ${hash} (${response.status})`, response.status)
    return length > 0 ? length : (await response.blob()).size
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

async function downloaded(hash: string, response: Response): Promise<Blob> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new BuilderServerError(`Could not download ${hash} (${response.status})`, response.status)
  }
  return response.blob()
}

/** One stored file by hash, read signed by the session so a draft's private file reads too; never HTTP-cached. */
export async function fetchContent(hash: string, signal?: AbortSignal): Promise<Blob> {
  return downloaded(hash, await readStored(hash, signal))
}

/** One stored file by hash, read as anyone can: what an approval deploys must be what its review shows everyone. */
export async function fetchPublicContent(hash: string): Promise<Blob> {
  assertContentHash(hash)
  return downloaded(hash, await fetch(getContentsStorageUrl(hash), { cache: 'no-store' }))
}

/** Downloads every file of a saved item from storage, keyed by path, for the local preview/editor. */
export async function fetchItemContents(item: Item): Promise<Record<string, Blob>> {
  const entries = await Promise.all(
    Object.entries(item.contents).map(async ([path, hash]) => [path, await fetchContent(hash)] as const)
  )
  return Object.fromEntries(entries)
}
