// Typed client for the Places API. Plain fetch; the pure helpers derive card fields from a DiscoverPlace and stay side-effect free for tests.

import { gatewaySignedPath, serviceUrl } from '@hud-host'
import { inShell, shellRequest } from '../../lib/shell'
import type { StoredLogin } from '../auth/sso'

const API_BASE = `${serviceUrl('places')}/api`

import type { DiscoverPlace } from '../../engine/protocol'

export type { DiscoverPlace }

export type PlacesOrderBy = 'most_active' | 'name' | 'created_at' | 'updated_at' | 'like_score_best'
export type PlacesOrder = 'asc' | 'desc'

export interface PlacesResponse {
  ok: boolean
  total: number
  data: DiscoverPlace[]
}

export interface FetchPlacesArgs {
  limit?: number
  offset?: number
  order_by?: PlacesOrderBy
  order?: PlacesOrder
  search?: string
  only_pois?: boolean
  categories?: string[]
  owner?: string
}

function buildParams(args: FetchPlacesArgs, withCategories: boolean): URLSearchParams {
  const params = new URLSearchParams()
  params.set('limit', String(args.limit ?? 24))
  params.set('offset', String(args.offset ?? 0))
  params.set('order_by', args.order_by ?? 'most_active')
  params.set('order', args.order ?? 'desc')
  if (args.search) params.set('search', args.search)
  if (args.owner) params.set('owner', args.owner)
  if (withCategories) {
    if (args.only_pois) params.set('only_pois', 'true')
    for (const c of args.categories ?? []) params.append('categories', c)
  }
  return params
}

async function getPlaces(path: string, params: URLSearchParams, login?: StoredLogin): Promise<PlacesResponse> {
  const url = `${API_BASE}${path}?${params.toString()}`
  let headers: Record<string, string> | undefined
  if (login) {
    const { signFetch, localSigner } = await import('../editorHost/host/sign')
    const sign = inShell
      ? (address: string, message: string) => shellRequest<string>('sign', { signer: address, message })
      : localSigner(login.identity)
    headers = await signFetch(login.identity, 'GET', url, sign, {}, gatewaySignedPath(url) ?? undefined)
  }
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`places API ${path} failed: ${res.status}`)
  const json = (await res.json()) as Partial<PlacesResponse>
  if (json.ok !== true || !Array.isArray(json.data)) throw new Error(`places API ${path} returned not-ok`)
  return { ok: true, total: json.total ?? json.data.length, data: json.data }
}

// Request cache: the Places page unmounts on close, so each response is memoized by full URL for five minutes. usePlaces reads it on mount so the grid paints at once; prefetchPlaces() warms the default entry during login.
// Cached promises run to completion (no abort); consumers guard against stale results themselves, since others may share a promise.
const CACHE_TTL = 5 * 60_000
const cache = new Map<string, { at: number; promise: Promise<PlacesResponse> }>()

export function clearPlacesCache(): void {
  cache.clear()
}

function cachedGet(path: string, params: URLSearchParams): Promise<PlacesResponse> {
  const url = `${path}?${params.toString()}`
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.promise
  const promise = getPlaces(path, params)
  cache.set(url, { at: Date.now(), promise })
  promise.catch(() => {
    if (cache.get(url)?.promise === promise) cache.delete(url)
  })
  return promise
}

export function fetchPlaces(args: FetchPlacesArgs = {}): Promise<PlacesResponse> {
  return cachedGet('/places', buildParams(args, true))
}

// Worlds take the same shape but no category / poi filters.
export function fetchWorlds(args: FetchPlacesArgs = {}): Promise<PlacesResponse> {
  return cachedGet('/worlds', buildParams(args, false))
}

// Destinations: the places-and-worlds feed the web and desktop clients read, ordered `highlighted DESC, user_count DESC`, with live presence when with_realms_detail is set.
// It ignores every order_by but most_active, and matches searches of 3+ characters only.

export interface FetchDestinationsArgs {
  limit?: number
  offset?: number
  order_by?: 'most_active'
  search?: string
  categories?: string[]
  owner?: string
  only_highlighted?: boolean
  only_favorites?: boolean
}

export function fetchDestinations(args: FetchDestinationsArgs = {}, login?: StoredLogin): Promise<PlacesResponse> {
  const params = new URLSearchParams()
  params.set('limit', String(args.limit ?? 24))
  params.set('offset', String(args.offset ?? 0))
  if (args.order_by) params.set('order_by', args.order_by)
  const q = args.search?.trim()
  if (q && q.length >= 3) params.set('search', q)
  if (args.owner) params.set('owner', args.owner)
  if (args.only_highlighted) params.set('only_highlighted', 'true')
  if (args.only_favorites) {
    if (!login || login.guest) return Promise.reject(new Error('Sign in to see your favourites.'))
    params.set('only_favorites', 'true')
  }
  params.set('with_realms_detail', 'true')
  params.set('with_live_events', 'true')
  for (const c of args.categories ?? []) params.append('categories', c)
  // Personal results must never enter the shared public cache or survive an account switch.
  return args.only_favorites ? getPlaces('/destinations', params, login) : cachedGet('/destinations', params)
}

export const BROWSE_ARGS = { limit: 48, offset: 0, order_by: 'most_active' as const }

export function prefetchPlaces(): void {
  void fetchDestinations(BROWSE_ARGS).catch(() => {})
}

export function placeCoords(p: DiscoverPlace): string {
  return p.world ? (p.world_name ?? '') : (p.base_position ?? p.positions?.[0] ?? '')
}

/** The catalogue's `like_rate`, as a percentage. Only voters with enough activity weigh in it, so it is
 *  not `likes / (likes + dislikes)`: the Sites cards and Place Detail show this same share. */
export function placeRating({ like_rate }: DiscoverPlace): number | undefined {
  if (like_rate == null || (typeof like_rate === 'string' && !like_rate.trim())) return undefined
  const rate = Number(like_rate)
  return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? Math.round(rate * 100) : undefined
}

export function placePlayers(p: DiscoverPlace): number {
  return p.user_count ?? 0
}

export function placeCreator(p: DiscoverPlace): string {
  return p.user_name || (isJunkContactName(p.contact_name) ? '' : p.contact_name) || (p.owner ?? '')
}

export function placeIsFeatured(p: DiscoverPlace): boolean {
  return p.highlighted === true
}

// Template cover art: the same bytes always hash the same, so a match means the creator never set one.
const DEFAULT_THUMBNAIL_HASHES = new Set([
  'bafkreidj26s7aenyxfthfdibnqonzqm5ptc4iamml744gmcyuokewkr76y',
  'bafkreiccptidkodtsbcmk7uw3afmuysu6eboocnr57dmwdg7voylyzg5hy'
])

function isPlaceholderImage(image?: string): boolean {
  if (!image || image.includes('/v2/map.png')) return true
  return DEFAULT_THUMBNAIL_HASHES.has(image.split('/').pop() ?? '')
}

// sdk-commands scaffolds every scene with contact name "SDK" — a default, not an identity.
function isJunkContactName(name?: string | null): boolean {
  const trimmed = name?.trim().toLowerCase()
  return !trimmed || trimmed === 'sdk'
}

export function isHiddenPlace(p: DiscoverPlace): boolean {
  const title = (p.title ?? '').trim().toLowerCase()
  if (title.includes('interactive-text') || title === 'empty') return true
  if (!p.world && (p.title?.startsWith('Road at ') ?? false) && (p.categories?.length ?? 0) === 0) return true
  if (isPlaceholderImage(p.image) && !(p.world && placePlayers(p) > 0)) return true
  if (p.owner || !isJunkContactName(p.contact_name)) return false
  return p.world ? placePlayers(p) === 0 : true
}

export type PlaceTeleport =
  | { kind: 'world'; realm: string }
  | { kind: 'parcel'; x: number; y: number }
  | null

export function placeTeleport(p: DiscoverPlace): PlaceTeleport {
  if (p.world) {
    return p.world_name ? { kind: 'world', realm: p.world_name } : null
  }
  const coord = p.base_position ?? p.positions?.[0]
  if (!coord) return null
  const [xs, ys] = coord.split(',')
  const x = Number(xs)
  const y = Number(ys)
  if (!Number.isFinite(x) || !Number.isFinite(y) || ys === undefined) return null
  return { kind: 'parcel', x, y }
}
