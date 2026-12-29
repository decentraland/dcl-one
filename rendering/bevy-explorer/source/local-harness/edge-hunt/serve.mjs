// Serves a built Explorer with the hunt overlay, the track realm and the log on one loopback port.
import { appendFile, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { explorer } from './download.mjs'

process.once('uncaughtException', error => { console.error(`\n${error.message}\n`); process.exit(1) })
const here = dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({ options: {
  app: { type: 'string' }, logs: { type: 'string', default: join(here, 'build/logs') }, port: { type: 'string', default: '4322' },
} })
const app = await realpath(values.app ? resolve(values.app) : await explorer(join(here, 'build')))
const realm = await realpath(join(here, 'track'))
const logs = resolve(values.logs)
await mkdir(logs, { recursive: true })
const port = Number(values.port)
const origin = `http://localhost:${port}`
const cid = (await readFile(join(realm, 'cid.txt'), 'utf8')).trim()
const entity = JSON.parse(await readFile(join(realm, cid), 'utf8'))
const manifest = JSON.parse(await readFile(join(app, 'sites-play.json'), 'utf8').catch(() => '{}'))
const build = { revision: manifest.build_revision ?? null, optimized: manifest.optimized ?? null }
const contents = new Set([cid, ...entity.content.map(item => item.hash)])

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json',
}
const ISOLATED_PAGES = new Set(['/app.html', '/engine/headless.html'])
const ABOUTS = new Map([
  ['/bridge-scene/static/BevyExplorerUI/about', '/bridge-scene/static/'],
  ['/movement-scene/static/MovementScene/about', '/movement-scene/static/'],
])
const START = '/?' + new URLSearchParams({ baseDomain: 'decentraland.zone', realm: `${origin}/realm/track`, position: '26,40', guest: '1' })

const zone = 'https://peer.decentraland.zone'
const about = {
  healthy: true, acceptingUsers: true,
  configurations: { realmName: 'EdgeHunt', networkId: 11155111, globalScenesUrn: [], spawnCoordinates: ['26,40'],
    scenesUrn: [`urn:decentraland:entity:${cid}?=&baseUrl=${origin}/realm/contents/`] },
  content: { healthy: true, publicUrl: `${origin}/realm/track/content` },
  bff: { healthy: true, publicUrl: `${zone}/bff` }, lambdas: { healthy: true, publicUrl: `${zone}/lambdas` },
  comms: { healthy: true, protocol: 'v3', fixedAdapter: 'offline:offline' },
}

function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }).end(JSON.stringify(value))
}

async function body(request, limit) {
  const parts = []
  let size = 0
  for await (const part of request) {
    size += part.length
    if (size > limit) throw Error('Body too large')
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

async function hunt(path, request, response) {
  if (path === '/hunt/build') return json(response, build)
  if (path === '/hunt/log' && request.method === 'POST') {
    const { session, summary, rows, full } = await body(request, 40e6)
    if (!/^[\w-]{1,60}$/.test(session)) return response.writeHead(400).end()
    const name = join(logs, `edge-hunt-${session}`)
    if (rows?.length) await appendFile(`${name}.rows.jsonl`, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    if (summary) await writeFile(`${name}.summary.json`, JSON.stringify(summary, null, 1))
    if (full) await writeFile(`${name}.json`, JSON.stringify(full))
    return json(response, { saved: full ? `${name}.json` : `${name}.summary.json` })
  }
  const file = { '/hunt/overlay.mjs': 'overlay.mjs', '/hunt/analyze.mjs': 'analyze.mjs' }[path]
  if (!file) return response.writeHead(404).end()
  response.writeHead(200, { 'Content-Type': MIME['.mjs'], 'Cache-Control': 'no-store' }).end(await readFile(join(here, file)))
}

async function serve(request, response) {
  const path = decodeURIComponent(request.url.split('?')[0])
  for (const [name, value] of [['Cross-Origin-Resource-Policy', 'cross-origin'], ['Access-Control-Allow-Origin', '*'],
    ['Access-Control-Allow-Headers', '*'], ['Cache-Control', 'no-store']]) response.setHeader(name, value)
  if (request.method === 'OPTIONS') return response.writeHead(204).end()
  if (path === '/' && !request.url.includes('realm=')) return response.writeHead(302, { Location: START }).end()
  if (path.startsWith('/hunt/')) return hunt(path, request, response)
  if (path === '/realm/track/about') return json(response, about)
  if (/^\/realm\/track(\/content)?\/entities\/active$/.test(path)) return json(response, [{ ...entity, id: cid }])
  const content = /^\/realm\/(?:track\/content\/)?contents\/(baf[a-z2-7]+)$/.exec(path)
  if (content) {
    if (!contents.has(content[1])) return response.writeHead(404).end()
    return response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(await readFile(join(realm, content[1])))
  }
  // The shell embeds the app page, which is isolated on its own.
  if (ISOLATED_PAGES.has(path)) response.setHeader('Document-Isolation-Policy', 'isolate-and-credentialless')
  else if (path !== '/' && path !== '/index.html') {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Cross-Origin-Embedder-Policy', 'credentialless')
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return response.writeHead(405).end()
  const file = await realpath(join(app, path.endsWith('/') ? path + 'index.html' : path)).catch(() => null)
  const within = file && relative(app, file)
  if (!within || within.startsWith('..' + sep) || isAbsolute(within) || !(await stat(file)).isFile()) return response.writeHead(404).end()
  if (ABOUTS.has(path)) {
    const value = JSON.parse(await readFile(file, 'utf8'))
    value.configurations.scenesUrn = value.configurations.scenesUrn.map(urn =>
      urn.replace(/([?&]baseUrl=)[^&]*/, (_, lead) => lead + origin + ABOUTS.get(path)))
    return json(response, value)
  }
  if (path === '/app.html') {
    const page = (await readFile(file, 'utf8')).replace('</body>', '<script type="module" src="/hunt/overlay.mjs"></script></body>')
    return response.writeHead(200, { 'Content-Type': MIME['.html'] }).end(page)
  }
  response.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': (await stat(file)).size })
  if (request.method === 'HEAD') response.end()
  else pipeline(createReadStream(file), response, () => {})
}

const servers = []
for (const address of ['127.0.0.1', '::1']) {
  const server = createServer((request, response) => serve(request, response).catch(error => {
    console.error(request.url.split('?')[0], error.message)
    if (!response.headersSent) response.writeHead(500)
    response.end()
  }))
  await new Promise((done, fail) => server.once('error', fail).listen(port, address, done)).catch(error => {
    if (error.code === 'EADDRINUSE') throw Error(`Port ${port} is busy: maybe the hunt already runs. Another port: pnpm start --port 4323`)
    if (address === '127.0.0.1') throw error
  })
  servers.push(server)
}
console.log(`
  STUCK KEY HUNT   build ${build.revision?.slice(0, 10) ?? 'unknown'}: main without the fix, plus a probe

  Open in Chrome:  ${origin}
  No sign-in or sound needed. Keep the tab in front. Wait for the counters at the top of the page.

  F2 FPS cap    F4 repeated hitches    F6 F7 F8 one hitch    F9 scene load    F10 save the log
  The buttons at the top of the page do the same. What to try: README.md

  Logs:  ${logs}
  Stop:  close the tab, then press Ctrl+C here
`)
const stop = () => { for (const server of servers) { server.closeAllConnections(); server.close() } process.exit(0) }
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
