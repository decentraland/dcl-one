// DOMAIN: the engine page's crash watchdog (deploy/web/engine/boot.js) and the benchmark stream: a
// crash it confirms, like a panic, ends the stream as a failure instead of leaving the run to the
// harness's timeout, and no text of the engine's reaches the stream unless the engine scrubbed it.
// boot.js is imported as the page does, over a stand-in for the engine module, with the stream the
// host asked for (`window.__bevyPerfStream`). Its watchdog ticks on fake timers.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
// boot.js reads window.__serviceUrl as it is evaluated: the host defines it there
import '../lib/baseDomain'
// @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
import { createPerfStream, crashBlock } from '../../../deploy/web/engine/perf_stream.js'
// @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
import { patchCreateBuffer } from '../../../deploy/web/engine/gpu_cache.js'

const engine = vi.hoisted(() => ({
  /** what the engine still held when it was asked, as the wasm export answers */
  perfTake: vi.fn(() => ({ csv: '', log: '' })),
  /** the bytes of the last allocation the engine's memory refused, 0 for none */
  refusedAllocation: vi.fn(() => 0),
  /** when that was, by the wall clock */
  refusedAllocationAt: vi.fn(() => Date.now()),
  crashEvent: vi.fn((..._report: unknown[]) => null)
}))

vi.mock('../../../deploy/web/engine/engine.js', () => ({
  initEngine: () => Promise.resolve(),
  // the engine never gets further than its boot: only the watchdog and the console hooks are under test
  prepareRender: () => new Promise(() => undefined),
  start: vi.fn(),
  applyOptionsToUrlParams: vi.fn(),
  engine_home_scene: vi.fn(),
  engine_terms_accepted: vi.fn(),
  engine_crash_event: (...report: unknown[]) => engine.crashEvent(...report),
  engine_refused_allocation: () => engine.refusedAllocation(),
  engine_refused_allocation_at: () => engine.refusedAllocationAt(),
  engine_set_pulse_certificate_hash: vi.fn(),
  engine_set_perf_stream: vi.fn(),
  engine_perf_take: () => engine.perfTake()
}))

type PageStream = { crash(source: string): unknown; panicked?(block: string): unknown }
type PageWindow = Window & {
  __bevyPerfStream?: { path: string; csv: boolean }
  __perfStream?: PageStream
  __perfAppend?: (name: string, text: string) => void
  __perfPanic?: (block: string) => void
  __engineExit?: () => void
  __engineExited?: boolean
  __engineHeartbeat?: () => void
  reportEngineError?: (err: unknown, source?: string) => void
  __rearmCrashWatchdog?: () => void
  __onEngineCrash?: (message: string, source: string, cause?: 'memory') => void
}
const page = window as PageWindow

/** A panic's block as the engine's panic hook hands it over, scrubbed by the engine. */
const ENGINE_PANIC_BLOCK =
  '13:14:15.678 - <color=#FF5C5C>[panic]</color>: \n' +
  'PanicException: panicked at src/lib.rs:5:9:\n' +
  '    connect wss://h.example/r?access_token=REDACTED\n' +
  'DebugLogReportHandler:LogExceptionInternal\n'

/** The console line `console_error_panic_hook` prints for the same panic: the engine's raw text. */
const PANIC_LINE = 'panicked at src/lib.rs:5:9:\nconnect wss://h.example/r?access_token=PAGESECRET\n\nStack:\n\nError'

const NOW = new Date(Date.UTC(2026, 9, 26, 13, 14, 15, 678))

const realError = console.error
const realLog = console.log
const sent: Array<{ url: string; body: string }> = []
let realStream: PageStream | undefined

/** One watchdog tick (WATCHDOG_MS). */
const tick = () => vi.advanceTimersByTime(2000)

/** Ticks until `done`, at most `limit` times; how many it took. */
function ticksUntil(done: () => boolean, limit = 30): number {
  let ticks = 0
  while (!done() && ticks < limit) {
    tick()
    ticks++
  }
  return ticks
}

/** A stream of the page's own sender to a server that takes everything, for what boot.js does to one. */
function ownStream(take?: () => unknown) {
  const posted: Array<{ url: string; body: string }> = []
  const stream = createPerfStream(
    { path: '/__perf/own', csv: true },
    {
      origin: 'http://localhost',
      wait: () => Promise.resolve(),
      now: () => NOW,
      take,
      fetch: async (url: string, init: { body: Uint8Array | string }) => {
        posted.push({ url: new URL(url).pathname, body: typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body) })
        return { status: 204 }
      }
    }
  ) as PageStream
  const body = (name: string) =>
    posted
      .filter((r) => r.url === `/__perf/own/${name}`)
      .map((r) => r.body)
      .join('')
  const ended = () => posted.some((r) => r.url === '/__perf/own/end')
  return { stream, body, ended }
}

/** Loads the page's script, in place of the one before it. */
async function loadPage() {
  vi.resetModules()
  vi.clearAllTimers()
  // before the import: boot.js wraps both, and keeps what it found as the real ones
  console.error = vi.fn()
  console.log = realLog
  // @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
  await import('../../../deploy/web/engine/boot.js')
}

beforeAll(async () => {
  // before the import: the watchdog's interval starts as boot.js is evaluated
  vi.useFakeTimers()
  page.__bevyPerfStream = { path: '/__perf/run', csv: true }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: Uint8Array | string }) => {
      sent.push({ url: new URL(url).pathname, body: typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body) })
      return { status: 204 }
    })
  )
  await loadPage()
  await vi.waitFor(() => expect(page.__perfStream).toBeDefined())
  realStream = page.__perfStream
})

afterAll(() => {
  console.error = realError
  console.log = realLog
  vi.unstubAllGlobals()
  vi.useRealTimers()
  delete page.__bevyPerfStream
  delete page.__perfStream
})

beforeEach(() => {
  sent.length = 0
  engine.perfTake.mockClear()
  engine.refusedAllocation.mockReturnValue(0)
  engine.refusedAllocationAt.mockImplementation(() => Date.now())
  engine.crashEvent.mockClear()
  delete page.__engineExited
  delete page.__onEngineCrash
  page.__rearmCrashWatchdog?.()
})

describe('a crash the watchdog confirms', () => {
  it('ends the benchmark stream as a failure, naming what stopped the engine, as a lost GPU device does', () => {
    const crash = vi.fn()
    const host = vi.fn()
    page.__perfStream = { crash }
    page.__onEngineCrash = host
    console.error('[gpu fatal] the WebGPU device was lost')
    // a reason, never the error's text: only the engine can scrub that
    expect(crash).toHaveBeenCalledExactlyOnceWith('gpu')
    // the host still hears of it, as before
    expect(host).toHaveBeenCalledWith('[gpu fatal] the WebGPU device was lost', 'gpu')
  })

  it('ends it once, however many errors follow', () => {
    const crash = vi.fn()
    page.__perfStream = { crash }
    console.error('[gpu fatal] the WebGPU device was lost')
    console.error('[gpu fatal] the WebGPU device was lost again')
    expect(crash).toHaveBeenCalledTimes(1)
  })

  it('leaves a run that ended itself alone: its frames stopping is no crash', () => {
    const crash = vi.fn()
    page.__perfStream = { crash }
    page.__engineExited = true
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(crash).not.toHaveBeenCalled()
  })

  it('does nothing to a page with no benchmark stream', () => {
    delete page.__perfStream
    const host = vi.fn()
    page.__onEngineCrash = host
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(host).toHaveBeenCalledTimes(1)
  })

  it('still reaches the host when the stream cannot take it', () => {
    page.__perfStream = {
      crash: () => {
        throw new Error('stream gone')
      }
    }
    const host = vi.fn()
    page.__onEngineCrash = host
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(host).toHaveBeenCalledTimes(1)
  })
})

describe('an engine panic', () => {
  it('whose block the engine handed over gets no second one from the console line that follows', async () => {
    const own = ownStream(engine.perfTake)
    page.__perfStream = own.stream
    // the engine's panic hook: the panic's block (what __perfPanic does with it)
    own.stream.panicked?.(ENGINE_PANIC_BLOCK)
    // then `console_error_panic_hook`'s line, with the engine's raw text
    console.error(PANIC_LINE)
    await vi.waitFor(() => expect(own.ended()).toBe(true))
    expect(own.body('log')).toBe(ENGINE_PANIC_BLOCK)
    expect(JSON.parse(own.body('end'))).toMatchObject({ exitCode: 101 })
    expect(engine.perfTake).not.toHaveBeenCalled()
  })

  it("whose block did not arrive ends the run with the page's own block, which holds none of the panic's text", async () => {
    engine.perfTake.mockReturnValueOnce({ csv: '', log: 'held line\n' })
    const own = ownStream(engine.perfTake)
    page.__perfStream = own.stream
    console.error(PANIC_LINE)
    await vi.waitFor(() => expect(own.ended()).toBe(true))
    const log = own.body('log')
    expect(log).toBe('held line\n' + crashBlock('panic', NOW))
    for (const raw of ['PAGESECRET', 'access_token', 'wss://', 'panicked at', 'src/lib.rs', 'Stack']) expect(log).not.toContain(raw)
    expect(JSON.parse(own.body('end'))).toMatchObject({ exitCode: 101 })
  })

  it('is the crash the host hears of even when the stream throws', () => {
    page.__perfStream = {
      crash: () => {
        throw new Error('stream gone')
      }
    }
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    console.error('panicked at src/lib.rs:5:9:\nseeded panic')
    // the heartbeat stops: the panic corroborates the stall at once, rather than after a hang
    expect(ticksUntil(() => host.mock.calls.length > 0)).toBeLessThan(8)
    expect(host).toHaveBeenCalledExactlyOnceWith('panicked at src/lib.rs:5:9:\nseeded panic', 'panic')
  })
})

describe('a stall', () => {
  it('that an error corroborates is shown at once, and ends the benchmark run only once it lasts as long as a hang', () => {
    const crash = vi.fn()
    const host = vi.fn()
    page.__perfStream = { crash }
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    page.reportEngineError?.('a HUD request was rejected', 'unhandledrejection')
    const shown = ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledExactlyOnceWith('a HUD request was rejected', 'unhandledrejection')
    expect(crash).not.toHaveBeenCalled()
    const ended = shown + ticksUntil(() => crash.mock.calls.length > 0)
    // one tick sees the last frame, then eight go by without one (HANG_TICKS)
    expect(ended).toBe(9)
    expect(crash).toHaveBeenCalledExactlyOnceWith('watchdog')
  })

  it('that recovers leaves the benchmark run going', () => {
    const crash = vi.fn()
    const host = vi.fn()
    page.__perfStream = { crash }
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    page.reportEngineError?.('a HUD request was rejected', 'unhandledrejection')
    ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledTimes(1)
    // a slow arrival: the frames come back and keep coming
    for (let i = 0; i < 20; i++) {
      page.__engineHeartbeat?.()
      tick()
    }
    expect(crash).not.toHaveBeenCalled()
    expect(host).toHaveBeenCalledTimes(1)
  })

  it('with no error ends the run when it is shown: a hang still fails', () => {
    const crash = vi.fn()
    const host = vi.fn()
    page.__perfStream = { crash }
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    expect(ticksUntil(() => host.mock.calls.length > 0)).toBe(9)
    expect(host).toHaveBeenCalledWith(expect.stringContaining('The engine stopped responding'), 'watchdog')
    expect(crash).toHaveBeenCalledExactlyOnceWith('watchdog')
  })

  it('that nothing ties to memory does not guess at it', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.not.stringContaining('memory'), 'watchdog')
  })
})

describe("the engine's own exit", () => {
  it('stands the watchdog down without a benchmark stream: a manual autopilot run is no crash', () => {
    delete page.__perfStream
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    page.__engineExit?.()
    expect(page.__engineExited).toBe(true)
    for (let i = 0; i < 20; i++) tick()
    expect(host).not.toHaveBeenCalled()
  })
})

// the stream boot.js made from `window.__bevyPerfStream`; it ends once, so the end is last
describe('the stream the page set up', () => {
  it('takes the panic block the engine hands over', () => {
    const stream = realStream as Required<PageStream>
    const panicked = vi.spyOn(stream, 'panicked').mockImplementation(() => undefined)
    try {
      page.__perfPanic?.(ENGINE_PANIC_BLOCK)
      expect(panicked).toHaveBeenCalledExactlyOnceWith(ENGINE_PANIC_BLOCK)
    } finally {
      panicked.mockRestore()
    }
  })

  it('takes what the engine still held, then ends with the crash in words of its own, over the wire', async () => {
    engine.perfTake.mockReturnValue({ csv: 'held rows\r\n', log: 'held line\n' })
    page.__perfStream = realStream
    page.__perfAppend?.('log', 'handed over\n')
    page.__perfAppend?.('csv', 'sent rows\r\n')
    console.error('[gpu fatal] the WebGPU device was lost: wss://h.example/r?access_token=GPUSECRET')
    await vi.waitFor(() => expect(sent.some((r) => r.url === '/__perf/run/end')).toBe(true))

    expect(engine.perfTake).toHaveBeenCalledTimes(1)
    const body = (path: string) => sent.filter((r) => r.url === path).map((r) => r.body).join('')
    expect(body('/__perf/run/csv')).toBe('sent rows\r\nheld rows\r\n')
    const log = body('/__perf/run/log')
    expect(log.startsWith('handed over\nheld line\n')).toBe(true)
    expect(log).toContain('PanicException: the GPU device was lost\nDebugLogReportHandler:LogExceptionInternal\n')
    expect(log).not.toContain('GPUSECRET')
    expect(log).not.toContain('[gpu fatal]')
    expect(JSON.parse(body('/__perf/run/end'))).toEqual({
      exitCode: 101,
      csvBytes: 'sent rows\r\nheld rows\r\n'.length,
      logBytes: log.length,
      failed: false
    })
  })
})

describe('a death from memory', () => {
  // the page remembers a refusal, or a lost device, for good
  beforeEach(loadPage)

  /** What gpu_cache.js makes of Chrome's error for a buffer of `size` it could not map. */
  function mappedBuffer(size: number, state: object = {}): string {
    const device = {
      limits: { maxBufferSize: 1 << 28 },
      createBuffer: () => {
        throw new RangeError(`createBuffer failed, size (${size}) is too large for the implementation when mappedAtCreation == true`)
      },
      ...state
    }
    patchCreateBuffer(device)
    try {
      ;(device.createBuffer as (descriptor: object) => void)({ size, usage: 12, mappedAtCreation: true })
    } catch (e) {
      return String(e)
    }
    throw new Error('the buffer was made')
  }

  /** The engine beats once, `error` is recorded, and the frames stop until the host hears of it. */
  function stopsAfter(error?: () => void) {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    error?.()
    ticksUntil(() => host.mock.calls.length > 0)
    return host
  }

  it('is named when the engine was refused an allocation, whose abort reads only `unreachable`', () => {
    const host = stopsAfter(() => {
      engine.refusedAllocation.mockReturnValue(67108864)
      page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker')
    })
    const message = "The engine ran out of memory (an allocation of 67108864 bytes failed).\n\nUncaught RuntimeError: unreachable"
    expect(host).toHaveBeenCalledExactlyOnceWith(message, 'engine worker', 'memory')
    // the Explorer Error says it too, and still where the crash surfaced
    expect(engine.crashEvent).toHaveBeenCalledExactlyOnceWith(message, 'engine worker', 'engine', 'confirmed', 0)
  })

  it('is named when the refusal left only a stall', () => {
    engine.refusedAllocation.mockReturnValue(4096)
    expect(stopsAfter()).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('The engine ran out of memory'), 'watchdog', 'memory')
  })

  it.each([
    'RangeError: WebAssembly.Memory(): could not allocate memory',
    'RangeError: WebAssembly.Memory.grow(): Maximum memory size exceeded',
    'RangeError: Array buffer allocation failed',
    'InternalError: out of memory'
  ])("is named by the browser's own error: %s", (error) => {
    const host = stopsAfter(() => page.reportEngineError?.(error, 'sandbox worker'))
    expect(host).toHaveBeenCalledExactlyOnceWith(`The page ran out of memory.\n\n${error}`, 'sandbox worker', 'memory')
  })

  it('is not claimed for a hang long after an error that said so and that the engine outlived', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    page.reportEngineError?.('RangeError: Array buffer allocation failed', 'unhandledrejection')
    for (let i = 0; i < 20; i++) {
      page.__engineHeartbeat?.()
      tick()
    }
    ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledExactlyOnceWith('RangeError: Array buffer allocation failed', 'unhandledrejection')
  })

  it('is not claimed for a panic by an error that came after it', () => {
    const host = stopsAfter(() => {
      console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
      page.reportEngineError?.('RangeError: Array buffer allocation failed', 'unhandledrejection')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('index out of bounds'), 'panic')
  })

  it('is named after a panic the engine outlived, which is not what stopped it', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
    for (let i = 0; i < 20; i++) {
      page.__engineHeartbeat?.()
      tick()
    }
    engine.refusedAllocation.mockReturnValue(4096)
    page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker')
    ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('The engine ran out of memory'), 'engine worker', 'memory')
  })

  it('is still named when another error follows the one that said so', () => {
    const host = stopsAfter(() => {
      page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
      page.reportEngineError?.('TypeError: Failed to fetch', 'unhandledrejection')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(
      'The page ran out of memory.\n\nRangeError: Array buffer allocation failed\n\nthen (unhandledrejection): TypeError: Failed to fetch',
      'engine worker',
      'memory'
    )
  })

  it('is named by the error that said so after a panic the engine outlived, as soon as any error confirms a stall', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
    for (let i = 0; i < 20; i++) {
      page.__engineHeartbeat?.()
      tick()
    }
    page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
    expect(ticksUntil(() => host.mock.calls.length > 0)).toBeLessThan(4)
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The page ran out of memory\.[^]*RangeError/), 'engine worker', 'memory')
  })

  it('is still named, with the error that said so, when a panic follows it', () => {
    const host = stopsAfter(() => {
      page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
      console.error('panicked at src/lib.rs:5:9:\nthe worker is gone')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(
      'The page ran out of memory.\n\nRangeError: Array buffer allocation failed\n\nthen (panic): panicked at src/lib.rs:5:9:\nthe worker is gone',
      'engine worker',
      'memory'
    )
  })

  it('is named again when the player dismissed it and the engine stayed dead', () => {
    const host = stopsAfter(() => page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker'))
    page.__rearmCrashWatchdog?.()
    ticksUntil(() => host.mock.calls.length > 1)
    expect(host).toHaveBeenCalledTimes(2)
    expect(host).toHaveBeenLastCalledWith(expect.stringMatching(/^The page ran out of memory\.\n\nRangeError/), 'engine worker', 'memory')
  })

  /** `first` and `second` are recorded 1.5 s and 0.6 s before the last frame: the frames outlive only the first. */
  function stopsAfterBoth(first: () => void, second: () => void) {
    return stopsAfter(() => {
      first()
      vi.advanceTimersByTime(900)
      page.__engineHeartbeat?.()
      second()
      vi.advanceTimersByTime(600)
      page.__engineHeartbeat?.()
    })
  }

  it('is named by the error at the stop, when the frames outlived one just before it', () => {
    const refused = () => page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
    const panicked = () => console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
    for (const first of [refused, panicked]) {
      const host = stopsAfterBoth(first, refused)
      expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The page ran out of memory\./), 'engine worker', 'memory')
      page.__rearmCrashWatchdog?.()
    }
  })

  it('is not claimed for a panic at the stop, when the frames outlived one just before it and a refusal', () => {
    engine.refusedAllocation.mockReturnValue(4096)
    const panicked = () => console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
    expect(stopsAfterBoth(panicked, panicked)).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('index out of bounds'), 'panic')
  })

  it("is still named when a panic follows the refused allocation's trap", () => {
    const host = stopsAfter(() => {
      engine.refusedAllocation.mockReturnValue(4096)
      page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker')
      console.error('panicked at src/lib.rs:5:9:\nthe worker is gone')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(
      'The engine ran out of memory (an allocation of 4096 bytes failed).\n\nUncaught RuntimeError: unreachable\n\nthen (panic): panicked at src/lib.rs:5:9:\nthe worker is gone',
      'engine worker',
      'memory'
    )
  })

  it("knows the refused allocation's trap when it comes as an error object", () => {
    const host = stopsAfter(() => {
      engine.refusedAllocation.mockReturnValue(4096)
      page.reportEngineError?.(new WebAssembly.RuntimeError('unreachable'), 'unhandledrejection')
      console.error('panicked at src/lib.rs:5:9:\nthe worker is gone')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The engine ran out of memory/), 'unhandledrejection', 'memory')
  })

  it('is still shown when an error whose message is no string follows', () => {
    const host = stopsAfter(() => {
      page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
      page.reportEngineError?.({ message: 500 }, 'unhandledrejection')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The page ran out of memory\.[^]*RangeError[^]*500/), 'engine worker', 'memory')
  })

  it.each(['before', 'after'])('is not claimed for a lost GPU device the player dismissed, by a buffer refused %s it', (when) => {
    const lost = () => console.error('[gpu fatal] the WebGPU device was lost')
    const refused = () => console.error('panicked at webgpu.rs:2214:63:\nRangeError: createBuffer failed (out of memory)')
    const host = stopsAfter(() => (when === 'before' ? [refused, lost] : [lost, refused]).forEach((happens) => happens()))
    expect(host).toHaveBeenCalledExactlyOnceWith('[gpu fatal] the WebGPU device was lost', 'gpu')
    page.__rearmCrashWatchdog?.()
    ticksUntil(() => host.mock.calls.length > 1)
    expect(host).toHaveBeenCalledTimes(2)
    // no third argument: the cause
    expect(host.mock.lastCall).toHaveLength(2)
  })

  it.each([
    ['is not claimed for', 'the WebGPU device was lost', null],
    ["is the graphics card's after", 'WebGPU device lost (unknown): out of memory', 'The graphics card ran out of memory.']
  ])('%s a GPU device lost while another crash was on screen: %s', (_, line, ranOut) => {
    const host = stopsAfter(() => console.error('panicked at webgpu.rs:2214:63:\nRangeError: createBuffer failed (out of memory)'))
    console.error(`[gpu fatal] ${line}`)
    page.__rearmCrashWatchdog?.()
    ticksUntil(() => host.mock.calls.length > 1)
    expect(host).toHaveBeenCalledTimes(2)
    const [message, , cause] = host.mock.lastCall ?? []
    expect(cause).toBe(ranOut ? 'memory' : undefined)
    if (ranOut) expect(message).toContain(ranOut)
  })

  it("is the graphics card's again when the player dismissed the lost device that said so", () => {
    const host = stopsAfter(() => console.error('[gpu fatal] WebGPU device lost (unknown): out of memory'))
    page.__rearmCrashWatchdog?.()
    ticksUntil(() => host.mock.calls.length > 1)
    expect(host).toHaveBeenLastCalledWith(expect.stringMatching(/^The graphics card ran out of memory\./), 'watchdog', 'memory')
  })

  it('is named by the error at the stop after more errors than are kept', () => {
    const refused = () => page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
    const host = stopsAfterBoth(() => {
      for (let i = 0; i < 100; i++) refused()
    }, refused)
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^The page ran out of memory\./), 'engine worker', 'memory')
  })

  it("is not claimed for a panic by the trap it ends in, after a refusal the engine survived", () => {
    engine.refusedAllocation.mockReturnValue(4096)
    const host = stopsAfter(() => {
      console.error('panicked at src/lib.rs:5:9:\nindex out of bounds')
      page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker')
    })
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('index out of bounds'), 'panic')
  })

  it('leaves the crash to the error that came with it, when the one that said so was outlived', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    page.__engineHeartbeat?.()
    page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
    for (let i = 0; i < 20; i++) {
      page.__engineHeartbeat?.()
      tick()
    }
    page.reportEngineError?.('TypeError: Failed to fetch', 'unhandledrejection')
    ticksUntil(() => host.mock.calls.length > 0)
    expect(host).toHaveBeenCalledExactlyOnceWith('TypeError: Failed to fetch', 'unhandledrejection')
  })

  it('is named by a panic over a buffer the browser had no memory to map', () => {
    const refused = mappedBuffer(65536)
    const panic = `panicked at wgpu/src/backend/webgpu.rs:1:1:\ncalled \`Result::unwrap()\` on an \`Err\` value: ${refused}`
    const host = stopsAfter(() => console.error(panic))
    expect(host).toHaveBeenCalledExactlyOnceWith(`The page ran out of memory.\n\n${panic}`, 'panic', 'memory')
  })

  it.each([
    ['whose size is no multiple of 4', 65537, {}],
    ['larger than the device allows', 1 << 29, {}],
    ['of a lost device', 65536, { __gpu_lost: true }]
  ])('is not claimed for a buffer %s, which the browser refuses alike', (_, size, device) => {
    expect(mappedBuffer(size, device)).not.toMatch(/memory/i)
  })

  it('is not claimed for a trap no refusal came before', () => {
    const host = stopsAfter(() => page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker'))
    expect(host).toHaveBeenCalledExactlyOnceWith('Uncaught RuntimeError: unreachable', 'engine worker')
  })

  it("is not claimed for a panic, which says its own cause, after a refusal the engine survived", () => {
    engine.refusedAllocation.mockReturnValue(4096)
    const host = stopsAfter(() => console.error('panicked at src/lib.rs:5:9:\nindex out of bounds'))
    expect(host).toHaveBeenCalledExactlyOnceWith('panicked at src/lib.rs:5:9:\nindex out of bounds', 'panic')
  })

  it('is not claimed for a lost GPU device after the engine alone was refused memory', () => {
    engine.refusedAllocation.mockReturnValue(4096)
    const host = vi.fn()
    page.__onEngineCrash = host
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(host).toHaveBeenCalledExactlyOnceWith('[gpu fatal] the WebGPU device was lost', 'gpu')
  })

  const REFUSED_TEXTURE = '%cERROR%c bevy/crates/bevy_render/src/web_worker.rs:121%c uncaptured wgpu error: OutOfMemory { source: "<WebGPU Error>" }'
  const INVALID_TEXTURE =
    '%cERROR%c bevy/crates/bevy_render/src/web_worker.rs:121%c uncaptured wgpu error: Validation { description: "[Invalid Texture] is invalid due to a previous error." }'
  const flood = (line: string) => {
    for (let i = 0; i < 30; i++) console.log(line)
  }

  it.each([
    '%cWARN%c crates/scene_runner/src/update_world/fonts.rs:557%c font `uncaptured wgpu error: OutOfMemory` is neither a scene file nor a family name',
    '%cERROR%c crates/scene_runner/src/a.rs:1%c `web_worker.rs:121%c uncaptured wgpu error: OutOfMemory {` failed'
  ])('is not claimed for a lost GPU device after a line that only quotes a refusal: %s', (line) => {
    const host = vi.fn()
    page.__onEngineCrash = host
    console.log(line)
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(host).toHaveBeenCalledExactlyOnceWith('[gpu fatal] the WebGPU device was lost', 'gpu')
  })

  it("is the graphics card's when the lost device says so", () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    console.error('[gpu fatal] WebGPU device lost (unknown): out of memory')
    expect(host).toHaveBeenCalledExactlyOnceWith(
      'The graphics card ran out of memory.\n\n[gpu fatal] WebGPU device lost (unknown): out of memory',
      'gpu',
      'memory'
    )
  })

  // how Dawn, Chrome's WebGPU, words a loss in its source; no real one was captured
  it.each([
    'ID3D12Device::CreateCommandAllocator failed with E_OUTOFMEMORY (0x8007000E)',
    'vkEndCommandBuffer failed with VK_ERROR_OUT_OF_DEVICE_MEMORY',
    'vkEndCommandBuffer failed with VK_ERROR_OUT_OF_HOST_MEMORY',
    'CreateHeap\n - While handling unexpected error type OutOfMemory when allowed errors are Validation.'
  ])("is the graphics card's or its driver's when the lost device gives the driver's code: %s", (why) => {
    const host = stopsAfter(() => console.error(`[gpu fatal] WebGPU device lost (unknown): ${why}`))
    const which = why.includes('HOST') ? 'driver' : 'card'
    expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`^The graphics ${which} ran out of memory\\.`)), 'gpu', 'memory')
  })

  it('is not claimed for a lost GPU device that only lists memory among the errors it would have allowed', () => {
    const line =
      '[gpu fatal] WebGPU device lost (unknown): DXGI_ERROR_DEVICE_HUNG\n - While handling unexpected error type Internal when allowed errors are (Validation|OutOfMemory).'
    const host = stopsAfter(() => console.error(line))
    expect(host).toHaveBeenCalledExactlyOnceWith(line, 'gpu')
  })

  it('is not claimed for a flood of GPU errors no refusal came before', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    flood(INVALID_TEXTURE)
    expect(host).toHaveBeenCalledExactlyOnceWith(INVALID_TEXTURE, 'runtime')
  })

  it('is named when the graphics card refused memory before the errors that stop the picture', () => {
    const crash = vi.fn()
    const host = vi.fn()
    page.__perfStream = { crash }
    page.__onEngineCrash = host
    console.log(REFUSED_TEXTURE)
    // one refusal is no death: the engine may run on without that texture
    expect(host).not.toHaveBeenCalled()
    flood(INVALID_TEXTURE)
    expect(host).toHaveBeenCalledExactlyOnceWith(`The graphics card ran out of memory.\n\n${INVALID_TEXTURE}`, 'runtime', 'memory')
    // the benchmark run still ends for what stopped it
    expect(crash).toHaveBeenCalledExactlyOnceWith('runtime')
  })

  it('is still named after the player dismissed it, as is the device lost later', () => {
    const host = vi.fn()
    page.__onEngineCrash = host
    console.log(REFUSED_TEXTURE)
    page.__rearmCrashWatchdog?.()
    console.error('[gpu fatal] the WebGPU device was lost')
    expect(host).toHaveBeenCalledExactlyOnceWith('The graphics card ran out of memory.\n\n[gpu fatal] the WebGPU device was lost', 'gpu', 'memory')
  })

  describe('in its Explorer Error', () => {
    const MINUTE = 60_000

    /** The frames go on for `ms`. */
    function framesFor(ms: number) {
      for (let passed = 0; passed < ms; passed += 2000) {
        page.__engineHeartbeat?.()
        tick()
      }
      page.__engineHeartbeat?.()
    }

    /** The engine is refused an allocation now. */
    function refuseEngine() {
      engine.refusedAllocation.mockReturnValue(4096)
      engine.refusedAllocationAt.mockReturnValue(Date.now())
    }

    const trap = () => page.reportEngineError?.('Uncaught RuntimeError: unreachable', 'engine worker')
    const lose = (why: string) => console.error(`[gpu fatal] WebGPU device lost (unknown): ${why}`)

    /** The memory fields of the one report sent: the domain, the confidence, the time since the refusal. */
    function reported() {
      ticksUntil(() => engine.crashEvent.mock.calls.length > 0)
      expect(engine.crashEvent).toHaveBeenCalledOnce()
      return engine.crashEvent.mock.calls[0].slice(2)
    }

    it.each([
      ['the lost device', () => lose('the GPU process ended')],
      ['a flood of GPU errors', () => flood(INVALID_TEXTURE)]
    ])('tells a refusal of the graphics card just before %s from one ten minutes earlier', async (_, crash) => {
      page.__engineHeartbeat?.()
      console.log(REFUSED_TEXTURE)
      crash()
      expect(reported()).toEqual(['graphics', 'suspected', 0])

      await loadPage()
      engine.crashEvent.mockClear()
      page.__engineHeartbeat?.()
      console.log(REFUSED_TEXTURE)
      framesFor(10 * MINUTE)
      crash()
      expect(reported()).toEqual(['graphics', 'suspected', 10 * MINUTE])
    })

    it('counts from the last refusal', () => {
      console.log(REFUSED_TEXTURE)
      framesFor(MINUTE)
      console.log(REFUSED_TEXTURE)
      framesFor(4000)
      lose('the GPU process ended')
      expect(reported()).toEqual(['graphics', 'suspected', 4000])
    })

    it.each([
      ['out of memory', 'graphics'],
      ['CreateHeap failed with E_OUTOFMEMORY (0x8007000E)', 'graphics'],
      ['vkEndCommandBuffer failed with VK_ERROR_OUT_OF_DEVICE_MEMORY', 'graphics_device'],
      ['vkEndCommandBuffer failed with VK_ERROR_OUT_OF_HOST_MEMORY', 'graphics_host']
    ])('confirms a lost device that says so, whatever was refused before: %s', (why, domain) => {
      console.log(REFUSED_TEXTURE)
      framesFor(MINUTE)
      lose(why)
      expect(reported()).toEqual([domain, 'confirmed', 0])
    })

    it('confirms a flood of the refusals themselves', () => {
      flood(REFUSED_TEXTURE)
      expect(reported()).toEqual(['graphics', 'confirmed', 0])
    })

    it("confirms the browser's own error", () => {
      framesFor(4000)
      page.reportEngineError?.('RangeError: Array buffer allocation failed', 'engine worker')
      expect(reported()).toEqual(['page', 'confirmed', 0])
    })

    it("confirms the trap a refused allocation ends in, but only suspects a refusal the engine had outlived", async () => {
      framesFor(4000)
      refuseEngine()
      trap()
      expect(reported()).toEqual(['engine', 'confirmed', 0])

      await loadPage()
      engine.crashEvent.mockClear()
      refuseEngine()
      framesFor(10 * MINUTE)
      trap()
      expect(reported()).toEqual(['engine', 'suspected', 10 * MINUTE])
    })

    it('only suspects a stall with no error, and counts to its last frame', () => {
      refuseEngine()
      framesFor(MINUTE)
      expect(reported()).toEqual(['engine', 'suspected', MINUTE])
    })

    it.each([
      ['a stall', refuseEngine, () => undefined, ['engine', 'suspected', MINUTE]],
      ['a trap', () => undefined, () => (refuseEngine(), trap()), ['engine', 'confirmed', 0]],
      ['a lost device', () => console.log(REFUSED_TEXTURE), () => lose('the GPU process ended'), ['graphics', 'suspected', MINUTE]]
    ])('is the same when the player dismissed %s and the engine stayed dead', (_, before, stop, memory) => {
      before()
      framesFor(MINUTE)
      stop()
      expect(reported()).toEqual(memory)
      page.__rearmCrashWatchdog?.()
      ticksUntil(() => engine.crashEvent.mock.calls.length > 1)
      expect(engine.crashEvent.mock.lastCall?.slice(2)).toEqual(memory)
    })

    it('still confirms the trap of a refused allocation when the device is lost after it', () => {
      const host = vi.fn()
      page.__onEngineCrash = host
      page.__engineHeartbeat?.()
      refuseEngine()
      trap()
      tick()
      lose('the GPU process ended')
      expect(reported()).toEqual(['engine', 'confirmed', 0])
      expect(host).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^The engine ran out of memory[^]*unreachable[^]*then \(gpu\): \[gpu fatal\]/),
        'engine worker',
        'memory'
      )
    })

    it('still confirms it when the device was lost on its crash screen, and the player dismissed that', () => {
      page.__engineHeartbeat?.()
      refuseEngine()
      trap()
      expect(reported()).toEqual(['engine', 'confirmed', 0])
      lose('the GPU process ended')
      page.__rearmCrashWatchdog?.()
      ticksUntil(() => engine.crashEvent.mock.calls.length > 1)
      expect(engine.crashEvent.mock.lastCall?.slice(2)).toEqual(['engine', 'confirmed', 0])
    })

    it('has none of it when the device was lost before the trap', () => {
      page.__engineHeartbeat?.()
      lose('the GPU process ended')
      expect(reported()).toEqual([])
      refuseEngine()
      trap()
      page.__rearmCrashWatchdog?.()
      ticksUntil(() => engine.crashEvent.mock.calls.length > 1)
      expect(engine.crashEvent.mock.lastCall).toHaveLength(2)
    })

    // bevy's web_worker.js prints a worker's rejected promise on the page: a trap in the render loop, which
    // is a task there, never reaches the worker's `error` event
    const reject = (reason: string) => console.error(`[render worker] unhandled rejection: ${reason}`)

    it.each([
      ['the trap of a refused allocation', 'RuntimeError: unreachable\n    at webgpu_build.wasm.abort', 'engine'],
      ["the browser's own error", 'RangeError: Array buffer allocation failed\n    at render', 'page']
    ])('confirms %s in the render loop, as soon as in the engine', (_, reason, domain) => {
      const host = vi.fn()
      page.__onEngineCrash = host
      framesFor(4000)
      if (domain === 'engine') refuseEngine()
      reject(reason)
      expect(ticksUntil(() => host.mock.calls.length > 0)).toBeLessThan(4)
      expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason), 'render worker', 'memory')
      expect(reported()).toEqual([domain, 'confirmed', 0])
    })

    it("does not take a worker's other rejections for what stopped the engine", () => {
      const host = stopsAfter(() => reject('TypeError: Failed to fetch'))
      expect(host).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('The engine stopped responding'), 'watchdog')
      expect(reported()).toEqual([])
    })

    it.each([
      ['a panic', () => console.error('panicked at src/lib.rs:5:9:\nboom'), 'panic', 'boom'],
      ['another trap', () => page.reportEngineError?.('Uncaught RuntimeError: memory access out of bounds', 'engine worker'), 'engine worker', 'out of bounds']
    ])('has none of it when %s came first, whatever runs out after it', async (_, stop, source, text) => {
      for (const after of [() => lose('out of memory'), () => page.reportEngineError?.('RangeError: Array buffer allocation failed', 'sandbox worker')]) {
        await loadPage()
        engine.crashEvent.mockClear()
        page.__engineHeartbeat?.()
        stop()
        tick()
        after()
        expect(reported()).toEqual([])
        expect(engine.crashEvent.mock.lastCall).toEqual([expect.stringContaining(text), source])
        // nor when the player dismissed it and the engine stayed dead
        page.__rearmCrashWatchdog?.()
        ticksUntil(() => engine.crashEvent.mock.calls.length > 1)
        expect(engine.crashEvent.mock.lastCall).toEqual([expect.stringContaining(text), source])
      }
    })

    it('suspects an earlier refusal of any trap: memory it never got can be read all the same', () => {
      refuseEngine()
      framesFor(MINUTE)
      page.reportEngineError?.('Uncaught RuntimeError: memory access out of bounds', 'engine worker')
      expect(reported()).toEqual(['engine', 'suspected', MINUTE])
    })

    it('has none of it for a crash memory does not explain', () => {
      framesFor(4000)
      trap()
      expect(reported()).toEqual([])
    })
  })
})
