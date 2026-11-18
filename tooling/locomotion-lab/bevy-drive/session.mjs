// A long-lived driven browser with a loopback control port, so probes don't reboot the client.
//   node session.mjs [--headed] [--url <url>] [--port 9333] [--chrome-flag=<flag>]...
// Control (127.0.0.1 only):
//   curl -s localhost:9333/console --data-binary '/world_state'
//   curl -s localhost:9333/eval --data-binary 'performance.now()'          (app frame)
//   curl -s localhost:9333/key --data-binary '{"code":"KeyW","down":true}'
//   curl -s 'localhost:9333/shot?name=foo'      -> bevy-drive/foo.jpg
//   curl -s 'localhost:9333/logs?n=40'
//   curl -s localhost:9333/run --data-binary 'probe-hold.mjs {"ms":2000}'   (default export (driver, args))
//   curl -s localhost:9333/quit
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as lib from './lib.mjs'

const argv = process.argv.slice(2)
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt }
const headless = !argv.includes('--headed')
const url = opt('--url', 'http://localhost:5173/')
const port = Number(opt('--port', '9333'))
const extra = argv.filter((a) => a.startsWith('--chrome-flag=')).map((a) => a.slice('--chrome-flag='.length))

const driver = await lib.start({ url, headless, args: extra, guestFirst: argv.includes('--guest-first') })
const body = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)) })

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const reply = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)) }
  try {
    const b = await body(req)
    switch (u.pathname) {
      case '/console': return reply(200, { ok: true, out: await driver.console(b.trim(), { timeout: Number(u.searchParams.get('timeout') ?? 60000) }) })
      case '/eval': return reply(200, { ok: true, out: await driver.appEval(b) })
      case '/cdp': { const { method, params } = JSON.parse(b); return reply(200, { ok: true, out: await driver.pageSend(method, params) }) }
      case '/key': { const { code, down } = JSON.parse(b); await lib.keyEvent(driver, code, down); return reply(200, { ok: true }) }
      case '/shot': await lib.shot(driver, u.searchParams.get('name') ?? 'shot'); return reply(200, { ok: true })
      case '/logs': return reply(200, driver.consoleMessages().slice(-Number(u.searchParams.get('n') ?? 30)))
      case '/contexts': return reply(200, driver.contextsSeen())
      case '/run': {
        const [file, ...rest] = b.trim().split(' ')
        const mod = await import(pathToFileURL(path.join(lib.HERE, file)).href + `?t=${Date.now()}`)
        return reply(200, { ok: true, out: await mod.default(driver, rest.length ? JSON.parse(rest.join(' ')) : {}, lib) })
      }
      case '/quit': reply(200, { ok: true }); await driver.close(); server.close(); return process.exit(0)
      default: return reply(404, { ok: false, error: 'unknown' })
    }
  } catch (e) {
    reply(500, { ok: false, error: String(e?.stack ?? e).slice(0, 2000) })
  }
})
server.listen(port, '127.0.0.1', () => lib.log({ listening: port, pid: process.pid }))
process.once('SIGINT', async () => { await driver.close(); process.exit(130) })
