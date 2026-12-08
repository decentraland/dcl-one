import { type Route } from 'playwright-core'
import { type BuilderServer } from './builderServer'
import { type Market } from './market'
import { previewPageHtml, type PreviewOptions } from './preview'
import { type Chain } from './rpc'

export type Req = {
  url: () => string
  method: () => string
  postData: () => string | null
  resourceType: () => string
  respond: (response: { status: number; headers?: Record<string, string>; body?: string | Buffer }) => Promise<void>
  continue: () => Promise<void>
}

export const requestOf = (intercepted: Route): Req => ({
  url: () => intercepted.request().url(),
  method: () => intercepted.request().method(),
  postData: () => intercepted.request().postData(),
  resourceType: () => intercepted.request().resourceType(),
  respond: response => intercepted.fulfill(response),
  continue: () => intercepted.continue()
})

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS'
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

export type Flags = Record<string, boolean>
export type ForcedErrors = Record<string, { status: number; body?: unknown }>

export type Credits = { balanceCents: number; credits: number }

export type Bridge = { port: number; state: Record<string, unknown>; model: Buffer }

export type RouteContext = {
  appOrigin: string
  builder: BuilderServer
  chain: Chain
  market: Market
  credits: Credits
  bridge?: Bridge
  previewAnswers: Array<{ method: string; result: string }>
  flags: Flags
  errors: ForcedErrors
  preview: PreviewOptions
  storage: Record<string, Buffer>
  data: ExternalData
}

export type ExternalData = {
  hotScenes: unknown[]
  blogPosts: unknown[]
  catalystEntities: unknown[]
}

export const DEFAULT_EXTERNAL_DATA: ExternalData = {
  hotScenes: [
    {
      id: 'scene-1',
      name: 'Neon Rooftop',
      baseCoords: [10, 20],
      usersTotalCount: 12,
      parcels: [[10, 20]],
      thumbnail: 'https://e2e.invalid/scene-1.png'
    },
    {
      id: 'scene-2',
      name: 'Pixel Gallery',
      baseCoords: [-5, 33],
      usersTotalCount: 4,
      parcels: [[-5, 33]],
      thumbnail: 'https://e2e.invalid/scene-2.png'
    }
  ],
  blogPosts: [
    {
      sys: { id: 'post-1' },
      fields: { id: 'creator-spotlight', title: 'Creator spotlight', publishedDate: '2026-10-30T00:00:00.000Z' }
    }
  ],
  catalystEntities: []
}

/** Stands in for analytics.js: forwards queued calls to node (__e2eAnalytics) so events survive navigations. */
const ANALYTICS_JS = `(function () {
  var queue = window.analytics || [];
  function record(method, args) {
    var plain = [].slice.call(args).filter(function (a) { return typeof a !== 'function'; });
    try { window.__e2eAnalytics && window.__e2eAnalytics(method, JSON.parse(JSON.stringify(plain))); } catch (e) {}
  }
  var analytics = { initialize: true, invoked: true };
  ['track', 'page', 'identify', 'group', 'alias'].forEach(function (method) {
    analytics[method] = function () { record(method, arguments); return Promise.resolve(); };
  });
  ['reset', 'on', 'once', 'off', 'debug', 'setAnonymousId', 'addSourceMiddleware', 'addDestinationMiddleware'].forEach(
    function (method) { analytics[method] = function () {}; }
  );
  analytics.ready = function (cb) { if (typeof cb === 'function') cb(); };
  analytics.user = function () { return { anonymousId: function () { return 'e2e-anonymous-id'; }, id: function () { return null; } }; };
  window.analytics = analytics;
  for (var i = 0; i < queue.length; i++) {
    var call = queue[i];
    if (Array.isArray(call) && typeof analytics[call[0]] === 'function') analytics[call[0]].apply(analytics, call.slice(1));
  }
})();`

const json = (req: Req, body: unknown, status = 200) =>
  req.respond({ status, headers: { 'content-type': 'application/json', ...CORS }, body: JSON.stringify(body) })

const empty = (req: Req, contentType = 'text/plain') =>
  req.respond({ status: 200, headers: { 'content-type': contentType, ...CORS }, body: '' })

function parseBody(req: Req): unknown {
  const raw = req.postData()
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export const NODE_SERVICE = /^\/(builder-api\/v1|marketplace-api|transactions-api\/v1|credits|content|lambdas)(\/.*)$/

export function route(req: Req, ctx: RouteContext): Promise<void> {
  const url = new URL(req.url())
  const { hostname, pathname } = url
  const method = req.method()

  if (ctx.bridge && url.hostname === 'localhost' && url.port === String(ctx.bridge.port)) {
    if (method === 'OPTIONS') return req.respond({ status: 204, headers: CORS })
    if (pathname === '/state') return json(req, ctx.bridge.state)
    if (pathname === '/model.glb') {
      return req.respond({
        status: 200,
        headers: { 'content-type': 'model/gltf-binary', ...CORS },
        body: ctx.bridge.model
      })
    }
    return json(req, {}, 404)
  }
  // Vite proxies /auth to the real auth site, so sign-in clicks stop here (same match as vite.config.ts).
  if (url.origin === ctx.appOrigin && /^\/auth(\/|$)/.test(pathname)) {
    return req.respond({
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<!doctype html><title>auth</title>'
    })
  }
  if (url.origin === ctx.appOrigin && pathname === '/internal/feature-flags') return json(req, { flags: ctx.flags, variants: {} })
  if (url.origin === ctx.appOrigin && pathname === '/internal/client-error') return req.respond({ status: 204 })
  if (url.origin === ctx.appOrigin && pathname.startsWith('/shop-api/')) return json(req, {}, 404)
  const [, service, path = ''] = (url.origin === ctx.appOrigin && pathname.match(NODE_SERVICE)) || []
  if (!service && (url.origin === ctx.appOrigin || url.protocol === 'data:' || url.protocol === 'blob:')) {
    return req.continue()
  }
  // Answer preflights so a forced error shows, not 'Failed to fetch'.
  if (method === 'OPTIONS') return req.respond({ status: 204, headers: CORS })

  const forced = Object.entries(ctx.errors).find(([key]) => {
    const [forcedMethod, fragment] = key.includes(' ') ? key.split(' ', 2) : [undefined, key]
    return (!forcedMethod || forcedMethod === method) && pathname.endsWith(fragment)
  })
  if (forced) return json(req, forced[1].body ?? { ok: false, error: 'forced e2e error' }, forced[1].status)

  if (hostname.startsWith('feature-flags.')) {
    return json(req, { flags: ctx.flags })
  }

  if (service === 'builder-api/v1') {
    const storage = path.match(/^\/storage\/contents\/(.+)$/)
    if (storage) {
      const file = ctx.storage[storage[1]]
      return file
        ? req.respond({ status: 200, headers: { 'content-type': 'application/octet-stream', ...CORS }, body: file })
        : req.respond({ status: 404, headers: CORS, body: '' })
    }
    // Bytes captured in the page before the request left (UPLOAD_CAPTURE_SCRIPT).
    if (method === 'POST' && /^\/items\/[^/]+\/(files|videos)$/.test(path)) return json(req, { ok: true })
    const answer = ctx.builder.handle(method, path, url.searchParams, parseBody(req))
    if (answer) return json(req, answer.body, answer.status)
    process.stderr.write(`[e2e] unmocked builder-server route: ${method} ${path}\n`)
    return json(req, { ok: false, error: 'unmocked e2e route' }, 501)
  }

  if (service === 'content' || service === 'lambdas') {
    if (pathname === '/lambdas/status') return json(req, { currentTime: Date.now() })
    if (pathname.startsWith('/lambdas/profiles/')) return json(req, { avatars: [] })
    if (pathname.startsWith('/lambdas/collections/wearables')) return json(req, { wearables: [] })
    if (pathname.startsWith('/content/contents/')) return req.respond({ status: 200, headers: CORS, body: PNG })
    if (pathname === '/content/entities/active') return json(req, ctx.data.catalystEntities)
    return json(req, [])
  }

  if (hostname.startsWith('realm-provider')) return json(req, ctx.data.hotScenes)

  if (hostname === 'cms-api.decentraland.org') {
    if (pathname.endsWith('/blog/posts'))
      return json(req, { items: ctx.data.blogPosts, total: ctx.data.blogPosts.length })
    if (pathname.endsWith('/blog/categories')) return json(req, { items: [] })
    return json(req, {}, 404)
  }

  if (hostname === 'api.github.com') return json(req, { assets: [] })

  if (service === 'credits') {
    if (/^\/users\/[^/]+\/credits$/.test(path)) return json(req, { usd: ctx.credits })
    if (method === 'POST' && path === '/credits/authorize-publication') {
      return json(req, {
        credit: {
          id: '0x' + '55'.repeat(32),
          amount: '1000000000000000000000',
          expiresAt: Math.floor(Date.now() / 1000) + 900,
          signature: '0x' + 'ab'.repeat(65)
        },
        externalCallSignature: '0x' + 'cd'.repeat(65)
      })
    }
  }

  if (service === 'marketplace-api') {
    const answer = ctx.market.handle(method, path, url.searchParams, parseBody(req))
    if (answer) return json(req, answer.body, answer.status)
  }

  if (service === 'transactions-api/v1' && method === 'POST' && path === '/transactions') {
    return json(req, ctx.chain.relay(req.postData() ?? '{}'))
  }

  if (hostname.startsWith('rpc-') || hostname.includes('rpc.') || pathname.includes('/rpc')) {
    return json(req, ctx.chain.handleRpc(req.postData() ?? '{}'))
  }

  if (hostname.endsWith('sentry.io') || hostname.startsWith('api.e.')) return empty(req)
  if (hostname.startsWith('evs.e.') || hostname === 'cdn.segment.com') {
    return req.respond({
      status: 200,
      headers: { 'content-type': 'application/javascript', ...CORS },
      body: ANALYTICS_JS
    })
  }
  if (hostname.includes('intercom')) return empty(req, 'application/javascript')

  if (hostname.startsWith('wearable-preview') && pathname === '/__e2e/answer') {
    ctx.previewAnswers.push({
      method: url.searchParams.get('method') ?? '',
      result: url.searchParams.get('result') ?? ''
    })
    return req.respond({ status: 204, headers: CORS })
  }
  if (hostname.startsWith('wearable-preview')) {
    return req.respond({
      status: 200,
      headers: { 'content-type': 'text/html', ...CORS },
      body: previewPageHtml(ctx.preview)
    })
  }

  const type = req.resourceType()
  if (type === 'image')
    return req.respond({ status: 200, headers: { 'content-type': 'image/png', ...CORS }, body: PNG })
  if (type === 'font' || type === 'media' || type === 'stylesheet') return empty(req)
  // Embeds and top-level navigations need HTML; anything else would download.
  if (type === 'document') {
    return req.respond({
      status: 200,
      headers: { 'content-type': 'text/html', ...CORS },
      body: '<!doctype html><title>external</title>'
    })
  }

  process.stderr.write(`[e2e] unmocked request: ${method} ${req.url()}\n`)
  return json(req, {}, 404)
}
