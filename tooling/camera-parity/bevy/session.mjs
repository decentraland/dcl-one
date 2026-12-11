// A long-lived driven web client with a loopback control port, for probing between runs without
// booting the client again.
//
//   node tooling/camera-parity/bevy/session.mjs [--url <url> | --web-app <dir> [--web-port 0]] [--port 9333]
//        [--headless] [--no-vsync]
//
// --web-app serves a built web app folder on loopback and opens it, as run-suite.mjs does.
//
// Control, on 127.0.0.1 only:
//   curl -s localhost:9333/console --data-binary '/camera_state'
//   curl -s 'localhost:9333/shot?file=<path>.jpg'      (a JPEG of the page)
//   curl -s 'localhost:9333/logs?n=40'
//   curl -s localhost:9333/quit
// On Git Bash for Windows, set MSYS_NO_PATHCONV=1 so a body such as "/camera_state" is not
// rewritten into a path.
import http from 'node:http'
import { writeFileSync } from 'node:fs'
import { log, parseArgs } from '../common.mjs'
import { DEFAULT_URL, serveWebApp, start } from './lib.mjs'

const a = parseArgs(process.argv.slice(2), { url: DEFAULT_URL, webApp: '', webPort: '0', port: '9333', headless: false, noVsync: false })
if (a.webApp && a.url !== DEFAULT_URL) throw new Error('--web-app serves the page itself: leave --url out')
const served = a.webApp ? await serveWebApp(a.webApp, Number(a.webPort)) : null
const driver = await start({ url: served?.url ?? a.url, headless: a.headless, vsync: !a.noVsync })
const closeAll = async () => {
  await driver.close()
  await served?.server.close()
}
const body = (req) => new Promise((resolve) => {
  let b = ''
  req.on('data', (c) => (b += c))
  req.on('end', () => resolve(b))
})

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost')
  const reply = (code, v) => {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(v))
  }
  try {
    const b = await body(req)
    switch (u.pathname) {
      case '/console':
        return reply(200, { ok: true, out: await driver.console(b.trim(), { timeout: Number(u.searchParams.get('timeout') ?? 60000) }) })
      case '/shot': {
        const file = u.searchParams.get('file')
        if (!file) return reply(400, { ok: false, error: 'shot needs ?file=<path>' })
        writeFileSync(file, await driver.screenshot())
        return reply(200, { ok: true, file })
      }
      case '/logs':
        return reply(200, driver.consoleMessages().slice(-Number(u.searchParams.get('n') ?? 30)))
      case '/quit':
        reply(200, { ok: true })
        await closeAll()
        server.close()
        return process.exit(0)
      default:
        return reply(404, { ok: false, error: 'unknown endpoint' })
    }
  } catch (e) {
    reply(500, { ok: false, error: String(e?.stack ?? e).slice(0, 2000) })
  }
})
server.listen(Number(a.port), '127.0.0.1', () => log({ listening: Number(a.port), pid: process.pid }))
process.once('SIGINT', async () => {
  await closeAll()
  process.exit(130)
})
