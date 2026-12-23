// The web client against dcl.dev: its live page (`deployed`), or a build folder served from this
// machine (`app`). Both sign in as a guest and stop in the lobby. Everything comes from dcl.dev
// except two services it has none of its own for, converted assets and feature flags.
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { chromeArgs } from './chrome.ts'
import { type Console, scrubCredentials } from './console.ts'
import { Explorer } from './explorer.ts'
import { buildAuthIdentity } from './identity.ts'
import { JUMP_IN, PageMessages, type ScenarioClient } from './run-scenario.ts'
import { serveWebApp, type StaticServer } from './serve.ts'
import type { Slot } from './slot.ts'
import { until } from './wait.ts'
import { type BrowserProcess, type Display, type LiveObjects, type TraceRecording, WebConsole } from './web.ts'

export const DCL_DEV = 'https://dcl.dev'
/** The only `decentraland.org` hosts a run may reach. */
export const ORG_HOSTS = ['abgen-cdn.decentraland.org', 'feature-flags.decentraland.org'] as const

/** What the live page tells its client that a build served elsewhere has to be told by its link. */
export interface LiveSettings {
  pulseServer: string
  abgenCdn: string
}

export interface ClientFacts {
  target: 'deployed' | 'app'
  /** The engine's version. */
  version: string
  /** Whether the build is optimized; unknown for the live page and for a folder that doesn't say. */
  optimized: boolean | null
  /** Whether the version was compared with the commit the folder names. A build of one's own names
   *  none. */
  versionChecked: boolean
  browser: string
  /** Where converted assets come from. */
  convertedAssets: string | null
  /** Where the feature flags came from. */
  featureFlags: string
  guest: 'new' | 'reused'
}

export interface DclDevClient extends ScenarioClient {
  readonly facts: ClientFacts
  processes(): Promise<BrowserProcess[]>
  display(): Promise<Display>
  /** The page as a player sees it, the HUD included, as a JPEG at the page's size. */
  screenshot(): Promise<Buffer>
  trace(categories: readonly string[]): Promise<TraceRecording>
  liveObjects<Class extends string>(reads: Record<Class, string>): Promise<LiveObjects<Class>>
  /** `text` without any credential, for a log or a file. */
  redact(text: string): string
}

export interface DclDevOptions {
  /** What the guest is called; `e2etester` by default. */
  guestName?: string
  /** A build folder to serve; the live page by default. */
  app?: string
  slot: Slot
  chrome?: string
  headless?: boolean
  windowSize?: [number, number]
  /** Gives the opening up when aborted; it then fails, with everything it started closed. */
  signal?: AbortSignal
}

/** When a refused file can be asked for again, in words; empty when no server says. Each of
 *  dcl.dev's servers counts alone, so a single request may reach one that would still answer. */
export async function refusedUntil(url: string, server = DCL_DEV): Promise<string> {
  // the page said which file it was, and a scene can make a page say anything
  if (URL.parse(url)?.origin !== server) return ''
  for (let ask = 0; ask < 6; ask++) {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
    const seconds = Number(response?.headers.get('retry-after'))
    if (response?.status !== 429 || !(seconds > 0)) continue
    const limit = response.headers.get('ratelimit-limit')
    return `the server gives this network files again in ${Math.ceil(seconds / 60)} min${limit ? ` (the limit it reached is ${limit})` : ''}`
  }
  return ''
}

/** Read what a link needs from the live page. Neither value has a stand-in: without its Pulse
 *  address a build looks for the production one. */
export function parseLiveSettings(html: string): LiveSettings {
  const json = /__DCL_PUBLIC__\s*=\s*(\{.*?\})\s*[;<]/s.exec(html)?.[1]
  const { pulseServer, abgenCdn } = (json ? JSON.parse(json) : {}) as Partial<LiveSettings>
  if (!pulseServer || !abgenCdn) throw new Error(`${DCL_DEV}/play/ does not say where its ${pulseServer ? 'converted assets are' : 'Pulse server is'}`)
  const { hostname } = new URL(abgenCdn)
  if (hostname.endsWith('.org') && !(ORG_HOSTS as readonly string[]).includes(hostname)) throw new Error(`converted assets moved to ${hostname}, which a run may not reach`)
  return { pulseServer, abgenCdn }
}

/** The link that opens a build at `origin` on dcl.dev's services, as CI's preview link does. */
export function appUrl(origin: string, live: LiveSettings): string {
  const url = new URL(origin)
  const services = {
    gateway: DCL_DEV,
    abgenCdn: live.abgenCdn,
    ethereumRpc: 'wss://dcl.dev/rpc',
    socialRpc: 'wss://dcl.dev/social-rpc',
    imposterSource: `${DCL_DEV}/bvimposters`,
    pulseServer: live.pulseServer,
    featureFlags: `https://${ORG_HOSTS[1]}`
  }
  for (const [name, value] of Object.entries(services)) url.searchParams.set(name, value)
  return url.href
}

/** Chrome's own rule for which hosts resolve. */
export function hostRules(): string {
  return `--host-resolver-rules=MAP *.org ~NOTFOUND, ${ORG_HOSTS.map((host) => `EXCLUDE ${host}`).join(', ')}`
}

/** The engine in a build's folder. */
export const ENGINE_WASM = 'engine/pkg/webgpu_build_bg.wasm'

export interface BuildInfo {
  /** The commit it was built from, or `local`. */
  revision: string
  engine?: { revision: string; optimized: boolean }
}

export async function openDclDev(options: DclDevOptions): Promise<DclDevClient> {
  const { slot } = options
  const messages = new PageMessages()
  let server: StaticServer | undefined
  let console_: WebConsole | undefined
  let explorer: Explorer | undefined
  let closed: Promise<void> | undefined
  const close = (): Promise<void> =>
    (closed ??= (async () => {
      await console_?.close()
      await server?.close()
      await slot.release()
    })())
  // whatever waits on the browser fails once it is closed
  options.signal?.addEventListener('abort', () => void console_?.close(), { once: true })
  const redact = (text: string): string => scrubCredentials(explorer?.redactSecrets(text) ?? text)
  try {
    const build = options.app ? await readBuild(options.app) : undefined
    const live = parseLiveSettings(await fetchText(`${DCL_DEV}/play/`))
    const served = new Set<string>()
    if (options.app) server = await slot.serve((port) => serveWebApp(options.app!, port, (file) => served.add(file)))
    console_ = await WebConsole.launch({
      url: server ? appUrl(server.url, live) : `${DCL_DEV}/play`,
      chrome: options.chrome,
      headless: options.headless,
      args: [...chromeArgs(), hostRules()],
      windowSize: options.windowSize ?? [1280, 800],
      profile: slot.profile,
      readyTimeoutMs: 180_000,
      onMessage: messages.push,
      onStartScreen: server ? acceptOwnLink : undefined,
      signal: options.signal
    })
    explorer = new Explorer(console_)
    await explorer.hudLogin(buildAuthIdentity(slot.guestKey), { guest: true, name: options.guestName ?? 'e2etester', look: 1 })
    await explorer.hud.wait(JUMP_IN, { state: 'actionable', timeoutMs: 90_000 })
    // a page or a worker kept from another build would bring its own
    if (server && !served.has(ENGINE_WASM)) throw new Error(`the page did not take its engine from ${options.app}`)
    const facts = { target: server ? 'app' : 'deployed', ...(await readFacts(explorer, live, build)), browser: console_.product, guest: slot.reused ? 'reused' : 'new' } as const
    options.signal?.throwIfAborted()
    const about = JSON.parse(await fetchText(`${DCL_DEV}/about`)) as { configurations?: { realmName?: string } }
    return {
      explorer,
      home: { url: DCL_DEV, name: about.configurations?.realmName ?? '' },
      worldUrl: (name) => `${DCL_DEV}/worlds-content-server/world/${name.toLowerCase()}`,
      messages,
      facts,
      processes: () => console_!.processes(),
      display: () => console_!.display(),
      screenshot: () => console_!.screenshot(),
      trace: (categories) => console_!.trace(categories),
      liveObjects: (reads) => console_!.liveObjects(reads),
      targets: () => console_!.targets(),
      cdp: console_.cdp,
      redact,
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Get past the start screen's question whether a link that sets its own servers is trusted: this
 *  run made the link. The answer is for this launch only. */
export async function acceptOwnLink(page: Console): Promise<void> {
  const { hud } = new Explorer(page)
  const advanced = { name: 'Advanced', role: 'button' }
  await hud.wait(advanced, { state: 'actionable', timeoutMs: 30_000 })
  await hud.click(advanced)
  // it comes up under the pointer, and a click is refused while its hover fades in
  await until(() => hud.click({ name: 'Continue anyway', role: 'button' }), () => true, { timeoutMs: 30_000, intervalMs: 100, what: 'the click on Continue anyway' })
}

export async function readBuild(folder: string): Promise<BuildInfo | undefined> {
  for (const file of ['index.html', 'app.html', 'engine/engine.js']) {
    await access(path.join(folder, file)).catch(() => {
      throw new Error(`${folder} is not a web build: it has no ${file}`)
    })
  }
  return readFile(path.join(folder, 'build-info.json'), 'utf8').then((text) => JSON.parse(text) as BuildInfo, () => undefined)
}

/** What this client is, once it is known to be the one asked for. */
export async function readFacts(explorer: Explorer, live: LiveSettings, build: BuildInfo | undefined): Promise<Pick<ClientFacts, 'version' | 'versionChecked' | 'optimized' | 'convertedAssets' | 'featureFlags'>> {
  const { version } = await explorer.json<{ version: string }>('/performance_state')
  const commits = [build?.revision, build?.engine?.revision].filter((revision) => /^[0-9a-f]{40}$/.test(revision ?? ''))
  if (commits.length > 0 && !commits.some((commit) => version.includes(commit!))) throw new Error(`the page runs ${version}, and the folder says that it holds ${commits.at(-1)}`)
  const flags = await until(
    () => explorer.json<{ source: string }>('/feature_flags'),
    ({ source }) => source !== 'pending',
    { timeoutMs: 30_000, what: 'the feature flags' }
  )
  // without them every flag reads off, which looks like a normal run
  if (flags.source !== 'service') throw new Error(`the feature flags are ${flags.source}`)
  const { base } = await explorer.json<{ base: string | null }>('/bevy_variants')
  if (base !== live.abgenCdn) throw new Error(`converted assets come from ${base ?? 'nowhere'}, not from ${live.abgenCdn}`)
  return { version, versionChecked: commits.length > 0, optimized: build?.engine?.optimized ?? null, convertedAssets: base, featureFlags: flags.source }
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return response.text()
}
