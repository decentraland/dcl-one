import { createServer } from 'node:http'
import { access, readFile } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildLibrary } from './library.mjs'
import { nativeO3de } from './native-o3de.mjs'
import { adaptGasp } from './adapt-gasp.mjs'
import { nativeGodot } from './native-godot.mjs'
import { nativeMocap } from './native-mocap.mjs'
import { nativeVoxell } from './native-voxell.mjs'
import { native100Style } from './native-100style.mjs'
import { legacyDcl } from './legacy-dcl.mjs'
import { nativeUnityBanks } from './native-unity-banks.mjs'
import { nativeCarousel } from './native-carousel.mjs'
import { nativeCmu } from './native-cmu.mjs'
import { nativeKinema } from './native-kinema.mjs'
import { nativeAccad } from './native-accad.mjs'
import { nativeMxm } from './native-mxm.mjs'

const folder = import.meta.dirname
const local = resolve(folder, '../.local')
const port = Number(process.argv[2] ?? 8270)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Expected a local port between 1024 and 65535')
const installed = join(folder, 'node_modules/three')
const three = await access(join(installed, 'build/three.module.js'))
  .then(() => installed, () => join(local, 'pivot-viewer-deps/node_modules/three'))
await access(join(three, 'build/three.module.js'))
const { files, sources } = await buildLibrary(local)
const math = await import(pathToFileURL(join(three, 'build/three.module.js')))
sources.push(...await adaptGasp(files, sources, math))
for (const load of [nativeO3de, native100Style, nativeMocap, nativeVoxell, nativeGodot,
  legacyDcl, nativeUnityBanks, nativeCarousel, nativeCmu, nativeKinema, nativeAccad, nativeMxm]) {
  try {
    const bank = await load(local, files, math)
    sources.push(...[].concat(bank))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    console.warn(load.name + ' skipped: ' + error.path)
  }
}
const staticFiles = new Map([
  ['/', 'index.html'], ['/viewer.mjs', 'viewer.mjs'], ['/playback.mjs', 'playback.mjs'], ['/style.css', 'style.css'],
])
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.bin': 'application/octet-stream', '.glb': 'model/gltf-binary' }

createServer(async (req, res) => {
  function send(status, mime, body, cache = 'no-store') {
    res.writeHead(status, { 'Content-Type': mime, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'GET or HEAD required')
  try {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/library.json') return send(200, 'application/json; charset=utf-8', JSON.stringify(sources))
    let source
    if (path.startsWith('/assets/')) source = files.get(path.slice('/assets/'.length))
    if (staticFiles.has(path)) source = join(folder, staticFiles.get(path))
    if (path.startsWith('/three/') && path.endsWith('.js')) {
      const file = resolve(three, path.slice('/three/'.length))
      const parts = relative(three, file).split(/[\\/]/)
      if (parts[0] === 'build' || parts[0] === 'examples' && parts[1] === 'jsm') source = file
    }
    if (!source) return send(404, 'text/plain', 'Not found')
    const body = Buffer.isBuffer(source) ? source : await readFile(source)
    const cache = path.startsWith('/three/') ? 'public, max-age=86400' : 'no-store'
    return send(200, types[extname(path === '/' ? 'index.html' : path)] ?? 'application/octet-stream', body, cache)
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error)
    send(error.code === 'ENOENT' ? 404 : 500, 'text/plain', 'Cannot load this resource')
  }
}).listen(port, '127.0.0.1', () => console.log('Pivot viewer: http://127.0.0.1:'+port+'/'))
