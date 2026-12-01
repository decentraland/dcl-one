// Run a second Explorer engine package against the already running local HUD and scene runtime.
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { extname, resolve, sep } from 'node:path'

const port = Number(process.argv[2])
const upstreamPort = 5173
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === upstreamPort || !process.argv[3]) {
  throw Error('Pass a separate loopback port and a compiled Explorer engine/pkg directory')
}
const pkg = resolve(process.argv[3])
const build = JSON.parse(await readFile(resolve(pkg, 'build-info.json'), 'utf8'))
const mime = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.json': 'application/json' }
const upstream = { hostname: 'localhost', port: upstreamPort }
const server = createServer(async (req, res) => {
  if (!req.url.startsWith('/') || req.url.startsWith('//')) {
    res.writeHead(400).end()
    return
  }
  const path = req.url.split('?')[0]
  if (path.startsWith('/engine/pkg/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    try {
      const file = resolve(pkg, decodeURIComponent(path.slice('/engine/pkg/'.length)))
      if (!file.startsWith(pkg + sep)) {
        res.writeHead(400).end()
        return
      }
      const info = await stat(file)
      if (!info.isFile()) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      })
      if (req.method === 'HEAD') res.end()
      else createReadStream(file).on('error', () => res.destroy()).pipe(res)
    } catch {
      res.writeHead(404).end()
    }
    return
  }

  const proxy = request({ ...upstream, path: req.url, method: req.method,
    headers: { ...req.headers, host: 'localhost:' + upstreamPort } }, reply => {
    res.writeHead(reply.statusCode, reply.headers)
    reply.pipe(res)
  })
  proxy.on('error', () => res.writeHead(502).end())
  req.pipe(proxy)
})

// Forward the development server's HMR and bridge WebSocket upgrades.
server.on('upgrade', (req, client, head) => {
  const peer = connect(upstreamPort, upstream.hostname, () => {
    const headers = { ...req.headers, host: 'localhost:' + upstreamPort }
    peer.write([`GET ${req.url} HTTP/${req.httpVersion}`,
      ...Object.entries(headers).map(([name, value]) => name + ': ' + value), '', ''].join('\r\n'))
    if (head.length) peer.write(head)
    client.pipe(peer).pipe(client)
  })
  const disconnect = () => { client.destroy(); peer.destroy() }
  for (const socket of [client, peer]) socket.on('error', disconnect)
})
server.listen(port, 'localhost', () => console.log(JSON.stringify({ port, pkg, build })))
