// A builder service on loopback for self-preview sessions: a collection's item listing, its
// signed preview-access check and the files read under a preview grant, as scripted. A token's
// layout is checked and its times read; its signatures are not (the engine's grant vectors and the
// node's own tests cover them). Every other path is 404.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { listen, type StaticServer } from './serve.ts'

/** One draft item, in the builder's listing shape; `files` maps a file name to its bytes. */
export interface StubItem {
  id: string
  name: string
  type: 'wearable' | 'emote'
  category: string
  files: Record<string, Buffer>
  mainFile: string
  thumbnail?: string
}

export interface StubRequest {
  method: string
  path: string
  /** The request carried the signed-fetch auth chain. */
  signed: boolean
}

export type GrantRefusal = 'expired' | 'invalid'

export interface BuilderStub extends StaticServer {
  /** The items `GET /v1/collections/<id>/items` lists, or a status to answer instead; called again,
   *  it changes what the next listing answers. */
  collection(id: string, items: StubItem[] | number): void
  /** `expired`: every token seen so far and the next new one read as expired from now on.
   *  `invalid`: every token reads as invalid, as a device clock far off makes them. */
  refuseGrants(how: GrantRefusal): void
  /** The distinct tokens each collection's files were read with. */
  readonly tokens: Map<string, Set<string>>
  /** The hashes of every file served, for checking the engine's cache afterwards. */
  readonly servedHashes: Set<string>
  readonly requests: StubRequest[]
}

export interface StubOptions {
  /** How far the stub's clock, sent as `Date`, is ahead of this machine's. */
  dateSkewSeconds?: number
}

const BODY_SHAPES = ['urn:decentraland:off-chain:base-avatars:BaseMale', 'urn:decentraland:off-chain:base-avatars:BaseFemale']
const MAX_TOKEN = 576
const HEADER = 174

/** From the bytes, as the builder's content hashes are: a file replaced under its name gets a new one. */
export function hashOf(bytes: Buffer): string {
  return `bafystub${createHash('sha256').update(bytes).digest('hex').slice(0, 48)}`
}

function listed(item: StubItem): unknown {
  const contents = Object.fromEntries(Object.entries(item.files).map(([file, bytes]) => [file, hashOf(bytes)]))
  const representations = BODY_SHAPES.map((shape) => ({ bodyShapes: [shape], mainFile: item.mainFile, contents: [item.mainFile] }))
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    rarity: 'rare',
    thumbnail: item.thumbnail,
    contents,
    data: item.type === 'wearable' ? { category: item.category, representations } : { category: item.category, loop: false, representations }
  }
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers })
  response.end(text)
}

function refused(response: ServerResponse, message: string): void {
  json(response, 401, { ok: false, error: 'Unauthenticated', data: { message } })
}

/** The collection id and expiry (Unix seconds) a token names, or null for one of no known layout. */
export function readToken(token: string): { collection: string; expires: number } | null {
  if (token.length > MAX_TOKEN || !/^[A-Za-z0-9_-]+$/.test(token)) return null
  const bytes = Buffer.from(token, 'base64url')
  if (bytes.length <= HEADER || (bytes[0] !== 1 && bytes[0] !== 2)) return null
  const hex = bytes.subarray(2, 18).toString('hex')
  const collection = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  return { collection, expires: bytes.readUInt32BE(18) + bytes.readUInt16BE(22) }
}

/** A draft wearable whose model is `glb`, a file of this suite. */
export function stubWearable(id: string, name: string, glb: string): StubItem {
  return { id, name, type: 'wearable', category: 'hat', files: { 'model.glb': readFileSync(glb) }, mainFile: 'model.glb' }
}

/** A draft emote whose animation is `glb`, a file of this suite. */
export function stubEmote(id: string, name: string, glb: string): StubItem {
  return { id, name, type: 'emote', category: 'dance', files: { 'anim.glb': readFileSync(glb) }, mainFile: 'anim.glb' }
}

/** Serve the stub on `port` (0 picks a free one). A collection not scripted answers 404. */
export async function serveBuilderStub(port: number, options: StubOptions = {}): Promise<BuilderStub> {
  const skew = options.dateSkewSeconds ?? 0
  const collections = new Map<string, StubItem[] | number>()
  const files = new Map<string, Buffer>()
  const tokens = new Map<string, Set<string>>()
  const expired = new Set<string>()
  const servedHashes = new Set<string>()
  const requests: StubRequest[] = []
  let invalid = false
  let expireNext = false
  const now = (): number => Math.floor(Date.now() / 1000) + skew
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const signed = request.headers['x-identity-auth-chain-0'] !== undefined
    requests.push({ method: request.method ?? '', path, signed })
    request.resume()
    request.on('end', () => {
      const route = /^\/v1\/collections\/([0-9a-f-]{36})\/(items|preview-access)$/.exec(path)
      if (request.method === 'GET' && route) {
        const [, id = '', what] = route
        const scripted = collections.get(id) ?? 404
        if (typeof scripted === 'number') return json(response, scripted, { ok: false, error: 'scripted' })
        if (what === 'items') return json(response, 200, { ok: true, data: scripted.map(listed) })
        const date: Record<string, string> = skew === 0 ? {} : { date: new Date(now() * 1000).toUTCString() }
        return json(response, 200, { ok: true, data: { collectionId: id } }, date)
      }
      const file = /^\/v1\/storage\/preview\/([^/]+)\/contents\/([A-Za-z0-9]+)$/.exec(path)
      if (request.method === 'GET' && file) {
        const [, token = '', hash = ''] = file
        const grant = readToken(token)
        if (grant == null || !collections.has(grant.collection)) return refused(response, 'Invalid grant')
        const seen = tokens.get(grant.collection) ?? new Set()
        if (expireNext && !seen.has(token)) {
          expired.add(token)
          expireNext = false
        }
        tokens.set(grant.collection, seen.add(token))
        if (invalid) return refused(response, 'Invalid grant')
        if (expired.has(token) || now() >= grant.expires) return refused(response, 'Expired grant')
        const bytes = files.get(hash)
        if (bytes === undefined) return json(response, 404, { ok: false, error: 'not found' })
        servedHashes.add(hash)
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length })
        return response.end(bytes)
      }
      json(response, 404, { ok: false, error: 'not found' })
    })
  })
  const bound = await listen(server, port)
  return {
    ...bound,
    url: bound.url.replace(/\/$/, ''),
    tokens,
    servedHashes,
    requests,
    collection: (id, items) => {
      collections.set(id, items)
      if (typeof items === 'number') return
      for (const item of items) for (const bytes of Object.values(item.files)) files.set(hashOf(bytes), bytes)
    },
    refuseGrants: (how) => {
      if (how === 'invalid') {
        invalid = true
        return
      }
      expireNext = true
      for (const seen of tokens.values()) for (const token of seen) expired.add(token)
    }
  }
}
