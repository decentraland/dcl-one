// The web transport: the #194 web driver runs Chrome over the DevTools pipe and runs each line as
// `window.engine_console_command(line)` in the app frame, with real input for the HUD commands.
import { pathToFileURL } from 'node:url'
import { ClientGoneError, type Console, ConsoleError, normalizeLine } from './console.ts'
import { WEB_DRIVER } from './paths.ts'

export interface WebLaunchOptions {
  url: string
  chrome?: string
  headless?: boolean
  args?: string[]
  windowSize?: [number, number]
  /** How long `ready()` may take: the engine worker's start plus the page's first load. */
  readyTimeoutMs?: number
  /** How long one command may take. */
  commandTimeoutMs?: number
  /** A folder for Chrome's profile that stays when the client closes; a temporary one by default. */
  profile?: string
  /** Called with everything the page says, as it says it. */
  onMessage?: (message: PageMessage) => void
  /** Runs once the page takes its own commands, before the engine starts. */
  onStartScreen?: (page: Console) => Promise<void>
  /** Gives the wait for the app up when aborted: the browser is closed and the launch fails with
   *  `BOOT_ABANDONED`. */
  signal?: AbortSignal
}

/** Something the page said: a `console.*` call, an exception, the browser's own log entry, or a
 *  `crash`. */
export interface PageMessage {
  at: number
  target: string
  kind: string
  text: string
}

/** What the page is drawn with. */
export interface Display {
  gpu: string
  width: number
  height: number
  pixelRatio: number
}

export interface BrowserProcess {
  id: number
  /** `browser`, `renderer`, `GPU` or a helper. */
  type: string
}

export interface TraceRecording {
  /** Puts a named moment in the trace, on its own clock. */
  mark(name: string): Promise<void>
  /** Writes the trace to `file`, gzipped. It can hold credentials: never keep it by default. */
  end(file: string): Promise<{ lost: boolean }>
}

/** What was read of every live object, by class, and how many workers did not answer. */
export interface LiveObjects<Class extends string> {
  values: Record<Class, unknown[]>
  silent: number
}

/** The page, one of its frames or a worker. */
export interface Target {
  id: string
  type: string
  title: string
  url: string
}

/** One command of Chrome's DevTools protocol, and its answer. The target is `page` (the default),
 *  `app` (the frame with the console), `browser`, or the id of one of the targets. */
export type Cdp = (method: string, params?: Record<string, unknown>, options?: { target?: string; timeout?: number }) => Promise<any>

/** What the suite uses of `local-harness/web-driver/driver.mjs`. */
interface WebDriver {
  ready(options?: { timeout?: number; startScreen?: boolean }): Promise<void>
  console(line: string, options?: { timeout?: number; startScreen?: boolean }): Promise<string>
  frameTargets(): unknown[]
  consoleMessages(): PageMessage[]
  screenshot(options?: { pageSize?: boolean }): Promise<Buffer>
  processes(): Promise<BrowserProcess[]>
  display(): Promise<Display>
  trace(categories: readonly string[]): Promise<TraceRecording>
  liveObjects<Class extends string>(reads: Record<Class, string>): Promise<LiveObjects<Class>>
  targets(): Promise<Target[]>
  cdp: Cdp
  resizeView(size: [number, number] | null, options?: { timeout?: number }): Promise<void>
  close(): Promise<void> | void
  readonly product?: string
}

/** A boot that did not become ready, with what the page said and how it looked: a timeout's
 *  message says only that the console never came. */
export class BootError extends Error {
  readonly console: string[]
  readonly screenshot: Buffer | undefined

  constructor(message: string, console: string[], screenshot: Buffer | undefined) {
    super(message)
    this.name = 'BootError'
    this.console = console
    this.screenshot = screenshot
  }
}

/** A console message as one line; what more it has is indented, so it can't pass for another. */
export function consoleLine(message: PageMessage): string {
  return `${new Date(message.at).toISOString().slice(11, 19)} ${message.target} ${message.kind}: ${message.text.replace(/\r?\n/g, '\n    ')}`
}

interface WebDriverModule {
  /** What `console` rejects with when the command's document is replaced or closed first. */
  readonly APP_GONE: string
  /** Whether a command failed with this message because the client is gone. */
  isClientGone(message: string): boolean
  launch(options: { url: string; chrome?: string; headless?: boolean; args?: string[]; windowSize?: [number, number]; profile?: string; onMessage?: (message: PageMessage) => void }): Promise<WebDriver>
  findChrome(env?: NodeJS.ProcessEnv): string | undefined
}

let driverModule: Promise<WebDriverModule> | undefined

export function webDriverModule(): Promise<WebDriverModule> {
  driverModule ??= import(pathToFileURL(WEB_DRIVER).href) as Promise<WebDriverModule>
  return driverModule
}

/** The Chrome the web driver would launch, or undefined when none is installed. */
export async function findChrome(): Promise<string | undefined> {
  try {
    return (await webDriverModule()).findChrome()
  } catch {
    return undefined
  }
}

/** A command whose document was replaced or closed before it answered, as by a click that loads
 *  the page again; the next command runs in the new document. */
export class DocumentGoneError extends ConsoleError {
  constructor(line: string, output: string) {
    super(line, output)
    this.name = 'DocumentGoneError'
  }
}

/** The page takes its own commands before it loads the engine, so soon. */
const START_SCREEN_TIMEOUT_MS = 60_000

/** What a boot fails with once its `signal` asked for it to be given up. */
export const BOOT_ABANDONED = 'the boot was abandoned'

export class WebConsole implements Console {
  readonly kind = 'web' as const
  readonly #driver: WebDriver
  readonly #startScreen: boolean
  readonly commandTimeoutMs: number

  private constructor(driver: WebDriver, commandTimeoutMs: number, startScreen = false) {
    this.#driver = driver
    this.#startScreen = startScreen
    this.commandTimeoutMs = commandTimeoutMs
  }

  /** The browser's name and version. */
  get product(): string {
    return this.#driver.product ?? ''
  }

  /** The browser's processes. */
  processes(): Promise<BrowserProcess[]> {
    return this.#driver.processes()
  }

  /** Records a Chrome trace. Its start holds the page still for about a second. */
  trace(categories: readonly string[]): Promise<TraceRecording> {
    return this.#driver.trace(categories)
  }

  /** Reads every live object of some classes in the page's workers, with a function's source for
   *  each. Chrome collects their garbage first. */
  liveObjects<Class extends string>(reads: Record<Class, string>): Promise<LiveObjects<Class>> {
    return this.#driver.liveObjects(reads)
  }

  display(): Promise<Display> {
    return this.#driver.display()
  }

  targets(): Promise<Target[]> {
    return this.#driver.targets()
  }

  cdp: Cdp = (...command) => this.#driver.cdp(...command)

  /** Start Chrome on `url` and wait until the app frame answers console commands. */
  static async launch(options: WebLaunchOptions): Promise<WebConsole> {
    const { launch } = await webDriverModule()
    let driver: WebDriver
    try {
      driver = await launch({
        url: options.url,
        chrome: options.chrome,
        headless: options.headless ?? false,
        args: options.args ?? [],
        windowSize: options.windowSize ?? [1600, 900],
        profile: options.profile,
        onMessage: options.onMessage
      })
    } catch (error) {
      // the driver closed the browser with the error; what the page said travels on the error
      const said = (error as { console?: unknown }).console
      if (Array.isArray(said)) throw new BootError(error instanceof Error ? error.message : String(error), said.map(consoleLine), undefined)
      throw error
    }
    const { signal } = options
    const abandon = (): void => void Promise.resolve(driver.close()).catch(() => {})
    signal?.addEventListener('abort', abandon, { once: true })
    try {
      if (signal?.aborted) throw new Error(BOOT_ABANDONED)
      const timeout = options.readyTimeoutMs ?? 300_000
      if (options.onStartScreen) {
        await driver.ready({ timeout: Math.min(timeout, START_SCREEN_TIMEOUT_MS), startScreen: true })
        await options.onStartScreen(new WebConsole(driver, 30_000, true))
      }
      await driver.ready({ timeout })
    } catch (error) {
      if (signal?.aborted) {
        await driver.close()
        throw new Error(BOOT_ABANDONED, { cause: error })
      }
      const said = driver.consoleMessages().map(consoleLine)
      const shot = await driver.screenshot().catch(() => undefined)
      await driver.close()
      throw new BootError(error instanceof Error ? error.message : String(error), said, shot)
    } finally {
      signal?.removeEventListener('abort', abandon)
    }
    return new WebConsole(driver, options.commandTimeoutMs ?? 120_000)
  }

  async run(line: string): Promise<string> {
    const normalized = normalizeLine(line)
    try {
      return await this.#driver.console(normalized, { timeout: this.commandTimeoutMs, startScreen: this.#startScreen })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const { APP_GONE, isClientGone } = await webDriverModule()
      if (message === APP_GONE) throw new DocumentGoneError(normalized, message)
      if (isClientGone(message)) throw new ClientGoneError(normalized, message)
      throw new ConsoleError(normalized, message)
    }
  }

  /** The page as a player sees it, the HUD included, as a JPEG at the page's size. */
  screenshot(): Promise<Buffer> {
    return this.#driver.screenshot({ pageSize: true })
  }

  /** What the page said and how it looks now: for a boot that opened but never arrived. */
  async evidence(): Promise<{ console: string[]; screenshot: Buffer | undefined }> {
    return {
      console: this.#driver.consoleMessages().map(consoleLine),
      screenshot: await this.#driver.screenshot().catch(() => undefined)
    }
  }

  /** Allows 20 s for the app frame to draw at the new size, past the driver's 5 s default. */
  async resizeView(size: [number, number] | null): Promise<void> {
    await this.#driver.resizeView(size, { timeout: 20_000 })
  }

  async close(): Promise<void> {
    await this.#driver.close()
  }
}
