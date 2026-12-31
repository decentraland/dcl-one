// Places for the full-screen map: the places covering parcels, the destinations search, the
// user's like and favourite on a place, and a place's photos.
//   from: the places service via BevyApi.kernelFetch, signed so each place carries the signed-in
//         user's own like, dislike and favourite;
//       + camera-reel for a place's photos;
//       + one place by id for the lobby's place details, with its connected players;
//       + whether the player may enter a world, from the engine's entry check.
import type { DiscoverPlace, PlacePhoto, SearchPlacesRequest, SignedPlace } from '@explorer-core/engine/protocol'
import { BevyApi } from '../bevy-api'
import type { Ctx } from '../bridge'
import { withKnownCounts, type PopulationState } from '@explorer-core/features/places/population'
import { serviceBase, signed, signedBody, signedBodyWithState, signedWithState } from '../http'

type PlaceRaw = Partial<Omit<DiscoverPlace, 'description' | 'image' | 'contact_name' | 'world_name'>> & {
  id: string
  description?: string | null
  image?: string | null
  contact_name?: string | null
  world_name?: string | null
}

function mapPlace(p: PlaceRaw): DiscoverPlace {
  const positions = Array.isArray(p.positions) ? p.positions : []
  return {
    ...p,
    title: p.title ?? '',
    description: p.description ?? '',
    image: p.image ?? '',
    positions,
    base_position: p.base_position ?? positions[0] ?? '',
    owner: p.owner ?? null,
    contact_name: p.contact_name ?? undefined,
    world_name: p.world_name ?? undefined
  }
}

const places = (rows: PlaceRaw[] | undefined, population: PopulationState | null): DiscoverPlace[] =>
  Array.isArray(rows) ? withKnownCounts(rows.map(mapPlace), population) : []

/** The places of a signed read; an unavailable population leaves their counts unknown. */
async function readPlaces(url: string): Promise<DiscoverPlace[]> {
  const { data, population } = await signedWithState<PlaceRaw[]>(url)
  return places(data, population)
}

async function placesAt(positions: string[], world?: string): Promise<DiscoverPlace[]> {
  if (positions.length === 0) return []
  if (world != null && world !== '') {
    // `names` turns `positions` off on the service, so the scenes covering them are put first here
    const scenes = await readPlaces(`${await serviceBase('places')}/api/places?names=${encodeURIComponent(world)}&with_realms_detail=true`)
    const covers = (p: DiscoverPlace): boolean => p.positions.some((at) => positions.includes(at))
    return [...scenes.filter(covers), ...scenes.filter((p) => !covers(p))]
  }
  const query = positions.map((p) => `positions=${p}`).join('&')
  return readPlaces(`${await serviceBase('places')}/api/places?${query}&with_realms_detail=true`)
}

const queryValue = (value: string): string => encodeURIComponent(value).replace(/%20/g, '+')

/** The destinations search's query. The service answers an empty `categories` with no places, so
 *  a search without text or without a category leaves that parameter out. */
function searchQuery(msg: SearchPlacesRequest): string {
  const params: string[] = []
  if (msg.search !== '') params.push(`search=${queryValue(msg.search)}`)
  params.push(`offset=${msg.offset}`, `limit=${msg.limit}`, `order_by=${msg.orderBy}`, 'order=desc')
  if (!msg.favorites && msg.category !== '') params.push(`categories=${encodeURIComponent(msg.category)}`)
  // The favourites are everything the user saved, whatever SDK built it.
  params.push('with_realms_detail=true', msg.favorites ? 'only_favorites=true' : 'only_sdk7=true')
  return params.join('&')
}

async function search(msg: SearchPlacesRequest): Promise<{ places: DiscoverPlace[]; total: number }> {
  // the whole body: the page needs `total` beside the places
  const { body, population } = await signedBodyWithState<{ data?: PlaceRaw[]; total?: number }>(`${await serviceBase('places')}/api/destinations?${searchQuery(msg)}`)
  const found = places(body?.data, population)
  return { places: found, total: body?.total ?? found.length }
}

const placeUrl = async (id: string, what: string): Promise<string> => `${await serviceBase('places')}/api/places/${encodeURIComponent(id)}/${what}`

async function photos(placeId: string, offset: number, limit: number): Promise<{ images: PlacePhoto[]; total: number }> {
  const url = `${await serviceBase('cameraReel')}/api/places/${encodeURIComponent(placeId)}/images?limit=${limit}&offset=${offset}`
  const body = await signedBody<{ images?: PlacePhoto[]; maxImages?: number }>(url)
  const images = (body?.images ?? []).filter((i) => typeof i.url === 'string')
  return { images, total: body?.maxImages ?? images.length }
}

// Every request is answered, a failed one with `failed`, so the page never waits for nothing.
export function registerPlaces(ctx: Ctx): void {
  ctx.on('getPlace', async (msg) => {
    try {
      const url = `${await serviceBase('places')}/api/destinations?ids=${encodeURIComponent(msg.id)}&with_connected_users=true`
      const { data: rows, population } = await signedWithState<SignedPlace[]>(url)
      const place = Array.isArray(rows) ? (withKnownCounts(rows, population).find((p) => p.id === msg.id) ?? null) : null
      ctx.send({ kind: 'place', requestId: msg.requestId, place })
    } catch (e) {
      console.error('[places] place read failed', e)
      ctx.send({ kind: 'place', requestId: msg.requestId, place: null })
    }
  })
  ctx.on('getWorldAccess', async (msg) => {
    try {
      ctx.send({ kind: 'worldAccess', requestId: msg.requestId, access: (await BevyApi.getWorldAccess?.(msg.world)) ?? 'failed' })
    } catch (e) {
      console.error('[places] world access failed', e)
      ctx.send({ kind: 'worldAccess', requestId: msg.requestId, access: 'failed' })
    }
  })
  ctx.on('getPlacesAt', async (msg) => {
    try {
      ctx.send({ kind: 'placesAt', request: msg.request, places: await placesAt(msg.positions, msg.world) })
    } catch (e) {
      console.error('[places] by parcel failed', e)
      ctx.send({ kind: 'placesAt', request: msg.request, places: [], failed: true })
    }
  })
  ctx.on('searchPlaces', async (msg) => {
    try {
      ctx.send({ kind: 'placeSearch', request: msg.request, ...(await search(msg)) })
    } catch (e) {
      console.error('[places] search failed', e)
      ctx.send({ kind: 'placeSearch', request: msg.request, places: [], total: 0, failed: true })
    }
  })
  ctx.on('setPlaceLike', async (msg) => {
    try {
      const vote = await signed<{ likes: number; dislikes: number; user_like: boolean; user_dislike: boolean }>(await placeUrl(msg.placeId, 'likes'), 'PATCH', {
        like: msg.like
      })
      if (vote == null) throw new Error('the place did not take the vote')
      ctx.send({ kind: 'placeLike', request: msg.request, ...vote })
    } catch (e) {
      console.error('[places] like failed', e)
      ctx.send({ kind: 'placeLike', request: msg.request, likes: 0, dislikes: 0, user_like: false, user_dislike: false, failed: true })
    }
  })
  ctx.on('setPlaceFavorite', async (msg) => {
    try {
      const fav = await signed<{ favorites: number; user_favorite: boolean }>(await placeUrl(msg.placeId, 'favorites'), 'PATCH', { favorites: msg.favorite })
      if (fav == null) throw new Error('the place did not take the favourite')
      ctx.send({ kind: 'placeFavorite', request: msg.request, ...fav })
    } catch (e) {
      console.error('[places] favourite failed', e)
      ctx.send({ kind: 'placeFavorite', request: msg.request, favorites: 0, user_favorite: false, failed: true })
    }
  })
  ctx.on('getPlacePhotos', async (msg) => {
    try {
      ctx.send({ kind: 'placePhotos', request: msg.request, ...(await photos(msg.placeId, msg.offset, msg.limit)) })
    } catch (e) {
      console.error('[places] photos failed', e)
      ctx.send({ kind: 'placePhotos', request: msg.request, images: [], total: 0, failed: true })
    }
  })
}
