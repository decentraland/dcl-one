// Thin wrapper over the engine's console-command RPC seam.
//
// Upstream bevy-explorer exposes `window.engine_console_command(line)` on the
// engine document (src/web.rs, attached in deploy/web/engine.js). The engine shares
// this document (EngineHost "Approach A", no iframe), so the target is just `window`;
// which window to point at is kept behind here so callers don't care.

import type { WelcomeState } from './generated'

/** Options the host decides for one launch (delivery `host` in the web param table, never a link's). */
export type LaunchHostOptions = { holdWorld?: boolean; sessionId?: string; campaignAnonUserId?: string }

type EngineWindow = Window & {
  engine_console_command?: (line: string) => Promise<string>
  __bevyGetWelcome?: () => Promise<unknown>
  __bevyReadyToLaunch?: boolean
  __bevyLaunch?: (realm?: string, position?: string, host?: LaunchHostOptions) => void
  __bevyHomeScene?: () => { realm: string | null; parcel: string; pinned: boolean } | null
  __bevyTermsAccepted?: () => boolean | null
  __bevyLoadProgress?: number
  __bevyLoadStep?: string | null
  __bevyPanic?: { message: string }
  __rearmCrashWatchdog?: () => void
}

export class EngineRpc {
  private win: EngineWindow | null = null

  setWindow(win: Window | null): void {
    this.win = win as EngineWindow | null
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

  async waitReady(timeoutMs = 90_000): Promise<void> {
    if (this.ready()) return
    await new Promise<void>((resolve, reject) => {
      const win = this.win
      const cleanup = (): void => {
        clearTimeout(deadline)
        clearInterval(poll)
        win?.removeEventListener('bevy-console-ready', onReady)
      }
      const onReady = (): void => {
        if (!this.ready()) return
        cleanup()
        resolve()
      }
      const deadline = setTimeout(() => {
        cleanup()
        reject(new Error('engine RPC did not become ready in time'))
      }, timeoutMs)
      // engine.js fires the event when it sets engine_console_command; the poll covers a wait
      // that started before this object had its window, which has no listener
      win?.addEventListener('bevy-console-ready', onReady)
      const poll = setInterval(onReady, 150)
    })
  }

  /** Run a console command line (e.g. "/login_guest") and return its reply. */
  async command(line: string): Promise<string> {
    await this.waitReady()
    return this.win!.engine_console_command!(line)
  }

  /** True when the engine's direct `SystemApi::GetWelcome` hook is wired on the window. */
  hasGetWelcome(): boolean {
    return typeof this.win?.__bevyGetWelcome === 'function'
  }

  /** Read the welcome state directly via `SystemApi::GetWelcome` without waiting for the bridge
   *  scene. Rejects at once without the hook, so the caller falls back to the bridge scene. */
  async getWelcome(): Promise<WelcomeState> {
    const read = this.win?.__bevyGetWelcome
    if (typeof read !== 'function') throw new Error('engine getWelcome not available')
    const state = (await read()) as Partial<Record<keyof WelcomeState, unknown>> | null | undefined
    // a page and an engine of different builds: the caller falls back to the bridge scene
    if (typeof state?.terms !== 'boolean' || typeof state.newProfile !== 'boolean') {
      throw new Error('engine getWelcome answered no welcome state')
    }
    return { terms: state.terms, newProfile: state.newProfile }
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
