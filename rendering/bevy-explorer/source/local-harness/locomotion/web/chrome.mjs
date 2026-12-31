import { spawn } from 'node:child_process'
import { access, open, readFile, realpath, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createServer } from 'node:http'
import { delimiter, extname, isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.webm': 'video/webm', '.webmanifest': 'application/manifest+json',
}
const APP_PAGES = new Set(['/app.html', '/engine/headless.html'])
const ABOUT_PATHS = new Map([
  ['/bridge-scene/static/BevyExplorerUI/about', '/bridge-scene/static/'],
  ['/movement-scene/static/MovementScene/about', '/movement-scene/static/'],
])

function listen(server, port, address) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, address, () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

async function closeServer(server) {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}

async function serveFile(root, origin, request, response) {
  let pathname
  try { pathname = decodeURIComponent(request.url.split('?')[0]) } catch {
    response.writeHead(400).end()
    return
  }
  response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  response.setHeader('Content-Security-Policy', "frame-ancestors 'self'")
  response.setHeader('X-Frame-Options', 'SAMEORIGIN')
  response.setHeader('Cache-Control', 'no-store')
  // The shipped HUD shell embeds an independently isolated app document.
  if (APP_PAGES.has(pathname)) {
    response.setHeader('Document-Isolation-Policy', 'isolate-and-credentialless')
  } else if (pathname !== '/' && pathname !== '/index.html') {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    response.setHeader('Cross-Origin-Embedder-Policy', 'credentialless')
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  if (!pathname.startsWith('/') || pathname.startsWith('//') ||
      pathname.split('/').includes('..') || /[\\:\x00-\x1f]/.test(pathname)) {
    response.writeHead(400).end()
    return
  }
  const requested = pathname.endsWith('/') ? pathname + 'index.html' : pathname
  const filename = await realpath(join(root, requested.slice(1))).catch(() => null)
  const within = filename && relative(root, filename)
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within) ||
      !(await stat(filename)).isFile()) {
    response.writeHead(404).end()
    return
  }
  const contentPath = ABOUT_PATHS.get(requested)
  if (contentPath) {
    const about = JSON.parse(await readFile(filename, 'utf8'))
    const urns = about.configurations?.scenesUrn
    if (Array.isArray(urns)) {
      about.configurations.scenesUrn = urns.map(urn => typeof urn === 'string'
        ? urn.replace(/([?&]baseUrl=)[^&]*/, (_, lead) => lead + new URL(contentPath, origin).href)
        : urn)
    }
    const body = JSON.stringify(about)
    response.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body) })
    response.end(request.method === 'HEAD' ? undefined : body)
    return
  }
  response.writeHead(200, {
    'Content-Type': MIME[extname(filename).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': (await stat(filename)).size,
  })
  if (request.method === 'HEAD') response.end()
  else pipeline(createReadStream(filename), response, () => {})
}

export async function serveApp(directory) {
  const root = await realpath(directory)
  let origin
  const makeServer = () => createServer((request, response) => {
    serveFile(root, origin, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  for (let attempt = 0; attempt < 5; attempt++) {
    const v4 = makeServer()
    const port = await listen(v4, 0, '127.0.0.1')
    origin = `http://localhost:${port}`
    const v6 = makeServer()
    try { await listen(v6, port, '::1') } catch (error) {
      if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(error.code)) {
        return { origin, close: () => closeServer(v4) }
      }
      await closeServer(v4)
      if (error.code === 'EADDRINUSE') continue
      throw error
    }
    return { origin, close: () => Promise.all([closeServer(v4), closeServer(v6)]) }
  }
  throw Error('Could not bind an unused localhost port')
}

async function chromePath(executable) {
  if (executable) {
    if (!isAbsolute(executable)) throw Error('--chrome must be an absolute path')
    await access(executable)
    return executable
  }
  const env = process.env
  const candidates = [
    ...(env.CHROME_PATH && isAbsolute(env.CHROME_PATH) ? [env.CHROME_PATH] : []),
    ...(process.platform === 'win32' ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
      .filter(Boolean).map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')) : []),
    ...(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : []),
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute).flatMap(root =>
      (process.platform === 'win32' ? ['chrome.exe'] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'])
        .map(name => join(root, name))),
  ]
  for (const candidate of candidates) {
    if (await stat(candidate).then(value => value.isFile(), () => false)) return candidate
  }
  throw Error('Chrome was not found. Pass --chrome with its absolute executable path')
}

const chromeFlags = [
  '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
  '--disable-session-crashed-bubble', '--hide-crash-restore-bubble', '--password-store=basic',
  '--disable-hang-monitor', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling', '--disable-background-mode', '--disable-sync', '--disable-default-apps',
  '--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks',
  '--autoplay-policy=no-user-gesture-required', '--force-high-performance-gpu', '--mute-audio',
  '--disable-gpu-vsync', '--disable-frame-rate-limit', '--log-level=3',
]

const CHROME_EXIT_MS = 15000

export async function startChrome(options, address) {
  const executable = await chromePath(options.chrome)
  const profile = join(options.out, 'chrome-profile')
  const args = [
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=1600,900', '--force-device-scale-factor=1',
    ...chromeFlags, ...(options.headed ? [] : ['--headless=new']), address,
  ]
  const log = await open(join(options.out, 'chrome.log'), 'wx')
  const child = spawn(executable, args, { stdio: ['ignore', log.fd, log.fd], windowsHide: !options.headed })
  const exited = new Promise(resolve => {
    child.once('error', resolve)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  await log.close()
  const exitedWithin = async ms => {
    const timer = new AbortController()
    try {
      return await Promise.race([exited.then(() => true), sleep(ms, false, { signal: timer.signal })])
    } finally { timer.abort() }
  }
  const marker = join(profile, 'DevToolsActivePort')
  let endpoint
  const endpointReady = async () => {
    const deadline = performance.now() + 30000
    while (performance.now() < deadline) {
      options.signal.throwIfAborted()
      const contents = await readFile(marker, 'utf8').catch(() => '')
      const [port, path] = contents.trim().split(/\r?\n/)
      if (/^[1-9]\d{0,4}$/.test(port) && /^\/devtools\/browser\/[a-f0-9-]+$/.test(path)) {
        endpoint = { http: `http://127.0.0.1:${port}`, browser: `ws://127.0.0.1:${port}${path}` }
        return endpoint
      }
      await sleep(100, null, { signal: options.signal })
    }
    throw Error('Owned Chrome did not expose DevTools')
  }
  return {
    flags: args.filter(flag => flag !== address && !flag.startsWith('--user-data-dir=')),
    ready: () => Promise.race([
      endpointReady(),
      exited.then(result => { throw Error(`Owned Chrome exited during boot: ${result.code ?? result.message ?? result.signal}`) }),
    ]),
    async close() {
      if (!child.pid) return { how: 'never started', ms: 0 }
      if (child.exitCode !== null || child.signalCode !== null) {
        return { how: `exited before shutdown (${child.exitCode ?? child.signalCode})`, ms: 0 }
      }
      const began = performance.now()
      if (endpoint) {
        let cdp
        try {
          cdp = await openCdp(endpoint.browser)
          await cdp.send('Browser.close', {}, undefined, 1500)
        } catch { /* Chrome may disconnect before acknowledging close. */ }
        finally { cdp?.close() }
      }
      // Chrome flushes its profile and frees the GPU process before it exits, which can take seconds.
      if (await exitedWithin(CHROME_EXIT_MS)) return { how: 'closed', ms: performance.now() - began }
      child.kill()
      if (await exitedWithin(CHROME_EXIT_MS)) return { how: 'terminated', ms: performance.now() - began }
      throw Error(`Owned Chrome (pid ${child.pid}) is still running ${2 * CHROME_EXIT_MS / 1000} s after shutdown`)
    },
  }
}

export async function openCdp(url) {
  const socket = new WebSocket(url)
  const connected = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(Error('Could not connect to owned Chrome DevTools')), { once: true })
  })
  const deadline = new AbortController()
  try {
    await Promise.race([connected, sleep(5000, null, { signal: deadline.signal }).then(() => { throw Error('CDP connection timed out') })])
  } catch (error) {
    socket.close()
    throw error
  } finally { deadline.abort() }
  let serial = 0
  const pending = new Map()
  const listeners = new Set()
  socket.addEventListener('message', ({ data }) => {
    const row = JSON.parse(data)
    if (row.id) {
      const request = pending.get(row.id)
      if (!request) return
      clearTimeout(request.timer)
      pending.delete(row.id)
      if (row.error) request.reject(Error(`${request.method}: ${row.error.message}`))
      else request.resolve(row.result)
    } else for (const listener of listeners) listener(row)
  })
  socket.addEventListener('close', () => {
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer)
      reject(Error('Owned Chrome DevTools closed'))
    }
    pending.clear()
  })
  return {
    onEvent(listener) { listeners.add(listener) },
    send(method, params = {}, sessionId, timeout = 6000) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) { reject(Error('Owned Chrome DevTools is closed')); return }
        const id = ++serial
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(Error(`${method} timed out`))
        }, timeout)
        pending.set(id, { method, timer, reject, resolve })
        socket.send(JSON.stringify({ id, method, params, sessionId }))
      })
    },
    close() { socket.close() },
  }
}

export async function attachApp(endpoint, origin, signal) {
  const deadline = performance.now() + 160000
  let game
  while (!game && performance.now() < deadline) {
    signal.throwIfAborted()
    const response = await fetch(endpoint.http + '/json/list', { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
    const pages = (await response.json()).filter(row => row.type === 'page' && new URL(row.url).origin === origin)
    if (pages.length > 1) throw Error('Expected exactly one owned Explorer tab')
    game = pages[0]
    if (!game) await sleep(100, null, { signal })
  }
  if (!game) throw Error('Owned Explorer tab did not appear')
  const cdp = await openCdp(game.webSocketDebuggerUrl)
  const sessions = new Map()
  const contexts = new Map()
  const panics = []
  async function enable(sessionId) {
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
    await cdp.send('Runtime.enable', {}, sessionId)
  }
  cdp.onEvent(row => {
    const { method, params, sessionId } = row
    if (method === 'Target.attachedToTarget') {
      sessions.set(params.sessionId, params.targetInfo)
      if (['iframe', 'worker'].includes(params.targetInfo.type)) enable(params.sessionId).catch(() => {})
    } else if (method === 'Target.detachedFromTarget') {
      sessions.delete(params.sessionId)
      for (const [id, context] of contexts) if (context.sessionId === params.sessionId) contexts.delete(id)
    } else if (method === 'Runtime.executionContextCreated') {
      const { context } = params
      if (context.origin === origin && context.auxData?.isDefault) {
        contexts.set(context.uniqueId, { uniqueContextId: context.uniqueId, sessionId })
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const { exceptionDetails: details } = params
      const text = details.exception?.description ?? details.text
      // The engine never answers again after a wasm trap.
      if (/^RuntimeError\b/.test(text)) panics.push(text.split('\n', 1)[0])
    } else if (method === 'Runtime.consoleAPICalled') {
      const text = params.args.map(arg => arg.value ?? '').join(' ')
      if (/\bpanicked at /.test(text)) panics.push(text.split('\n', 2).join(' ').slice(0, 300))
    } else if (method === 'Runtime.executionContextDestroyed') contexts.delete(params.executionContextUniqueId)
    else if (method === 'Runtime.executionContextsCleared') {
      for (const [id, context] of contexts) if (context.sessionId === sessionId) contexts.delete(id)
    }
  })
  const evaluate = async (target, expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      uniqueContextId: target.uniqueContextId, expression, awaitPromise: true, returnByValue: true,
    }, target.sessionId)
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  try {
    await enable()
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 1600, screenHeight: 900,
    })
    await cdp.send('Page.bringToFront')
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    while (performance.now() < deadline) {
      signal.throwIfAborted()
      for (const context of contexts.values()) {
        try {
          if (await evaluate(context, 'typeof window !== "undefined" && typeof window.engine_console_command === "function" && !!document.getElementById("mygame-canvas")')) {
            if (context.sessionId) await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, context.sessionId)
            return { cdp, sessions, panics, evaluate: expression => evaluate(context, expression) }
          }
        } catch (error) {
          if (!/context|session/i.test(error.message)) throw error
        }
      }
      await sleep(100, null, { signal })
    }
    throw Error('The local app did not expose its isolated canvas and engine console')
  } catch (error) {
    cdp.close()
    throw error
  }
}

export async function inspectRenderWorkers({ cdp, sessions }, origin) {
  const workers = [...sessions].filter(([, info]) =>
    info.type === 'worker' && info.url.startsWith(origin + '/engine/') && info.url.includes('/snippets/bevy_internal-'))
  return await Promise.all(workers.map(async ([sessionId, info]) => {
    const objectGroup = 'locomotion-smoke-device'
    try {
      const prototype = await cdp.send('Runtime.evaluate', { expression: 'globalThis.GPUCanvasContext?.prototype', objectGroup }, sessionId)
      const prototypeObjectId = prototype.result.objectId
      if (!prototypeObjectId) return { worker: new URL(info.url).pathname, devices: [] }
      const { objects } = await cdp.send('Runtime.queryObjects', { prototypeObjectId, objectGroup }, sessionId)
      const result = await cdp.send('Runtime.callFunctionOn', {
        objectId: objects.objectId,
        functionDeclaration: `function () {
          return Array.from(this).flatMap(context => {
            const config = context.getConfiguration();
            const info = config?.device?.adapterInfo;
            if (!info) return [];
            const { vendor, device, architecture, description, isFallbackAdapter } = info;
            return [{ vendor, device, architecture, description, isFallbackAdapter, format: config.format,
              backend: info.backend ?? null, isolated: self.crossOriginIsolated }];
          });
        }`,
        returnByValue: true,
      }, sessionId)
      if (result.exceptionDetails) throw Error('Worker GPUCanvasContext inspection failed')
      return { worker: new URL(info.url).pathname, devices: result.result.value }
    } catch (error) {
      return { worker: new URL(info.url).pathname, error: error.message, devices: [] }
    } finally { await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, sessionId, 1200).catch(() => {}) }
  }))
}
