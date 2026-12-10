// Thin wrapper over the engine's console-command RPC seam.
//
// Upstream bevy-explorer exposes `window.engine_console_command(line)` on the
// engine document (src/web.rs, attached in deploy/web/engine.js). The engine shares
// this document (EngineHost "Approach A", no iframe), so the target is just `window`;
// which window to point at is kept behind here so callers don't care.

import type { SceneLoadingState } from './protocol'

/** Options the host decides for one launch (delivery `host` in the web param table, never a link's). */
export type LaunchHostOptions = { holdWorld?: boolean; sessionId?: string; campaignAnonUserId?: string }

export type BootUpdate = { ready: boolean; progress: number; step: string | null }

type TelemetrySink = {
  onSceneLoading: (state: SceneLoadingState) => void
  onPlayerReady: (ready: boolean) => void
}

type EngineWindow = Window & {
  engine_console_command?: (line: string) => Promise<string>
  __bevyReadyToLaunch?: boolean
  __bevyReadyPromise?: Promise<void>
  __bevyConsoleReadyPromise?: Promise<void>
  __bevyLaunch?: (realm?: string, position?: string, host?: LaunchHostOptions) => void
  __bevyHomeScene?: () => { realm: string | null; parcel: string; pinned: boolean } | null
  __bevyTermsAccepted?: () => boolean | null
  __bevyLoadProgress?: number
  __bevyLoadStep?: string | null
  __bevyPanic?: { message: string }
  __rearmCrashWatchdog?: () => void
  __bevySceneLoading?: SceneLoadingState | null
  __bevyPlayerReady?: boolean | null
  __bevyTelemetry?: TelemetrySink
  __onSceneLoading?: (json: string | SceneLoadingState) => void
  __onPlayerReady?: (ready: boolean) => void
}

function normalizeSceneLoading(raw: string | SceneLoadingState): SceneLoadingState | null {
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (parsed == null || typeof parsed !== 'object') return null
    const obj = parsed as Record<string, unknown>
    return {
      visible: Boolean(obj.visible),
      realmConnected: Boolean(obj.realmConnected),
      title: typeof obj.title === 'string' ? obj.title : '',
      pendingAssets: typeof obj.pendingAssets === 'number' ? obj.pendingAssets : null
    }
  } catch {
    return null
  }
}

export class EngineRpc {
  private win: EngineWindow | null = null
  private readonly sceneLoadingListeners = new Set<(state: SceneLoadingState) => void>()
  private readonly playerReadyListeners = new Set<(ready: boolean) => void>()
  private telemetrySink: TelemetrySink | null = null
  private installedSceneLoading: ((json: string | SceneLoadingState) => void) | null = null
  private installedPlayerReady: ((ready: boolean) => void) | null = null

  setWindow(win: Window | null): void {
    const prev = this.win
    if (prev != null) {
      if (this.telemetrySink != null && prev.__bevyTelemetry === this.telemetrySink) {
        delete prev.__bevyTelemetry
      }
      if (this.installedSceneLoading != null && prev.__onSceneLoading === this.installedSceneLoading) {
        delete prev.__onSceneLoading
      }
      if (this.installedPlayerReady != null && prev.__onPlayerReady === this.installedPlayerReady) {
        delete prev.__onPlayerReady
      }
    }
    this.telemetrySink = null
    this.installedSceneLoading = null
    this.installedPlayerReady = null

    this.win = win as EngineWindow | null
    if (this.win == null) return

    const target = this.win
    const sink: TelemetrySink = {
      onSceneLoading: (state) => {
        this.sceneLoadingListeners.forEach((fn) => fn(state))
      },
      onPlayerReady: (ready) => {
        this.playerReadyListeners.forEach((fn) => fn(ready))
      }
    }
    this.telemetrySink = sink
    target.__bevyTelemetry = sink

    // Install compatible window callbacks if boot.js hasn't loaded yet (or in tests without boot.js);
    // boot.js forwards to the same window.__bevyTelemetry sink if it runs afterwards.
    if (typeof target.__onSceneLoading !== 'function') {
      const handler = (raw: string | SceneLoadingState): void => {
        const state = normalizeSceneLoading(raw)
        if (state == null) return
        target.__bevySceneLoading = state
        target.__bevyTelemetry?.onSceneLoading(state)
      }
      this.installedSceneLoading = handler
      target.__onSceneLoading = handler
    }
    if (typeof target.__onPlayerReady !== 'function') {
      const handler = (ready: boolean): void => {
        const value = Boolean(ready)
        target.__bevyPlayerReady = value
        target.__bevyTelemetry?.onPlayerReady(value)
      }
      this.installedPlayerReady = handler
      target.__onPlayerReady = handler
    }

    if (target.__bevySceneLoading != null) {
      const stashed = target.__bevySceneLoading
      this.sceneLoadingListeners.forEach((fn) => fn(stashed))
    }
    if (typeof target.__bevyPlayerReady === 'boolean') {
      const stashed = target.__bevyPlayerReady
      this.playerReadyListeners.forEach((fn) => fn(stashed))
    }
  }

  /** Subscribe to direct engine→page SceneLoadingUi pushes (`window.__onSceneLoading`). */
  onSceneLoading(fn: (state: SceneLoadingState) => void): () => void {
    this.sceneLoadingListeners.add(fn)
    if (this.win?.__bevySceneLoading != null) {
      fn(this.win.__bevySceneLoading)
    }
    return () => {
      this.sceneLoadingListeners.delete(fn)
    }
  }

  /** Subscribe to direct engine→page player-ready pushes (`window.__onPlayerReady`). */
  onPlayerReady(fn: (ready: boolean) => void): () => void {
    this.playerReadyListeners.add(fn)
    if (typeof this.win?.__bevyPlayerReady === 'boolean') {
      fn(this.win.__bevyPlayerReady)
    }
    return () => {
      this.playerReadyListeners.delete(fn)
    }
  }

  /** Clear cached direct telemetry on logout so a subsequent session never replays stale state. */
  clearTelemetry(): void {
    if (this.win == null) return
    this.win.__bevySceneLoading = null
    this.win.__bevyPlayerReady = null
  }

  /** True once the WASM is compiled + GPU cache warm (manualParams mode) — ready to be launched. */
  readyToLaunch(): boolean {
    return this.win?.__bevyReadyToLaunch === true
  }

  /** Overall weighted boot progress (0–100) from the engine loader; 0 if the engine isn't ready yet. */
  loadProgress(): number {
    return this.win?.__bevyLoadProgress ?? 0
  }

  /** Current boot step id ('download'|'compile'|'init'|'workers'|'gpu') or null. */
  loadStep(): string | null {
    return this.win?.__bevyLoadStep ?? null
  }

  /** Last Rust panic text captured from the engine console (manualParams boot), or null. The throw
   *  that reaches us is only a generic "unreachable" trap; the readable message is stashed here. */
  enginePanic(): { message: string } | null {
    return this.win?.__bevyPanic ?? null
  }

  /** Drop the stashed panic once consumed — it's set on every "panicked at" log and never cleared by
   *  the engine, so a later read (a fresh launch throw, or the boot poll) would surface a stale one. */
  clearEnginePanic(): void {
    if (this.win) this.win.__bevyPanic = undefined
  }

  /** Re-arm the engine's crash watchdog (resets its `shown` flag) after the host dismisses a runtime
   *  crash — otherwise a second genuine crash hits the watchdog's `if (shown) return` and is swallowed. */
  rearmCrashWatchdog(): void {
    this.win?.__rearmCrashWatchdog?.()
  }

  /** Boot the bevy app at a realm/position (only valid in manualParams mode, after readyToLaunch). */
  launch(realm?: string, position?: string, host?: LaunchHostOptions): void {
    this.win?.__bevyLaunch?.(realm, position, host)
  }

  /** The home that applies at startup: the pinned realm (null = none pinned; the caller uses
   *  its own default realm), the "x,y" parcel and whether a home is pinned. Available alongside readyToLaunch — i.e. BEFORE
   *  launch, which is what lets the places picker's Skip target home. Null until the engine
   *  module is up. */
  homeScene(): { realm: string | null; parcel: string; pinned: boolean } | null {
    return this.win?.__bevyHomeScene?.() ?? null
  }

  /** Whether the persisted config has accepted the terms, BEFORE launch (alongside readyToLaunch).
   *  Null when unknown. */
  termsAccepted(): boolean | null {
    return this.win?.__bevyTermsAccepted?.() ?? null
  }

  ready(): boolean {
    return typeof this.win?.engine_console_command === 'function'
  }

  /**
   * Subscribe to boot progress and ready-to-launch updates pushed by `boot.js`
   * (`bevy:load-progress`, `bevy:ready-to-launch`, `__bevyReadyPromise`).
   * Keeps a fallback timer only until the first event arrives, so legacy/mock hosts that flip
   * `__bevyReadyToLaunch` without dispatching events still resolve.
   */
  onBootUpdate(cb: (state: BootUpdate) => void): () => void {
    if (this.readyToLaunch()) {
      cb({ ready: true, progress: 100, step: null })
      return () => {}
    }
    const target: (Window & typeof globalThis) | null =
      (this.win as (Window & typeof globalThis) | null) ?? (typeof window !== 'undefined' ? window : null)
    let done = false
    let fallback: ReturnType<typeof setInterval> | null = null

    const stopFallback = (): void => {
      if (fallback != null) {
        clearInterval(fallback)
        fallback = null
      }
    }

    const cleanup = (): void => {
      done = true
      stopFallback()
      target?.removeEventListener('bevy:load-progress', onProgress)
      target?.removeEventListener('bevy:ready-to-launch', onReady)
    }

    const finish = (): void => {
      if (done) return
      cleanup()
      cb({ ready: true, progress: 100, step: null })
    }

    const onProgress = (event: Event): void => {
      if (done) return
      stopFallback()
      const detail = (event as CustomEvent<{ progress?: number; step?: string | null }>).detail
      cb({
        ready: false,
        progress: typeof detail?.progress === 'number' ? detail.progress : this.loadProgress(),
        step: detail?.step !== undefined ? detail.step : this.loadStep()
      })
    }

    const onReady = (): void => {
      finish()
    }

    target?.addEventListener('bevy:load-progress', onProgress)
    target?.addEventListener('bevy:ready-to-launch', onReady)
    this.win?.__bevyReadyPromise?.then(finish, () => {})

    fallback = setInterval(() => {
      if (done) return
      if (this.readyToLaunch()) {
        finish()
      } else {
        cb({ ready: false, progress: this.loadProgress(), step: this.loadStep() })
      }
    }, 200)

    return cleanup
  }

  async waitReady(timeoutMs = 90_000): Promise<void> {
    if (this.ready()) return
    const target: (Window & typeof globalThis) | null =
      (this.win as (Window & typeof globalThis) | null) ?? (typeof window !== 'undefined' ? window : null)

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let fallback: ReturnType<typeof setInterval> | null = null
      let timeout: ReturnType<typeof setTimeout> | null = null

      const cleanup = (): void => {
        if (fallback != null) {
          clearInterval(fallback)
          fallback = null
        }
        if (timeout != null) {
          clearTimeout(timeout)
          timeout = null
        }
        target?.removeEventListener('bevy:console-ready', check)
      }

      const check = (): void => {
        if (settled || !this.ready()) return
        settled = true
        cleanup()
        resolve()
      }

      target?.addEventListener('bevy:console-ready', check)
      this.win?.__bevyConsoleReadyPromise?.then(check, () => {})

      // Fallback for mock/legacy hosts that assign engine_console_command without firing events.
      fallback = setInterval(check, 150)
      timeout = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('engine RPC did not become ready in time'))
      }, timeoutMs)

      // Re-check synchronously in case it became ready between the initial check and listener wiring.
      check()
    })
  }

  /** Run a console command line (e.g. "/login_guest") and return its reply. */
  async command(line: string): Promise<string> {
    await this.waitReady()
    return this.win!.engine_console_command!(line)
  }

  /** True while the engine is still compiling shaders for the current scene — i.e. revealing the
   *  world now would show black/untextured models. Read from the engine doc's `#shader-compiling`
   *  indicator (same document). Best-effort: false when the window/element isn't reachable. */
  renderBusy(): boolean {
    try {
      const w = this.win as (Window & typeof globalThis) | null
      const el = w?.document.getElementById('shader-compiling')
      return el != null && w!.getComputedStyle(el).display !== 'none'
    } catch {
      return false
    }
  }
}
