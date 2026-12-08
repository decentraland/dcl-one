// Thin wrapper over the engine's console-command RPC seam.
//
// Upstream bevy-explorer exposes `window.engine_console_command(line)` on the
// engine document (src/web.rs, attached in deploy/web/engine.js). The engine shares
// this document (EngineHost "Approach A", no iframe), so the target is just `window`;
// which window to point at is kept behind here so callers don't care.

export type LaunchHostOptions = { holdWorld?: boolean; sessionId?: string; campaignAnonUserId?: string }

type EngineWindow = Window & {
  engine_console_command?: (line: string) => Promise<string>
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

  readyToLaunch(): boolean {
    return this.win?.__bevyReadyToLaunch === true
  }

  loadProgress(): number {
    return this.win?.__bevyLoadProgress ?? 0
  }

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

  launch(realm?: string, position?: string, host?: LaunchHostOptions): void {
    this.win?.__bevyLaunch?.(realm, position, host)
  }

  homeScene(): { realm: string | null; parcel: string; pinned: boolean } | null {
    return this.win?.__bevyHomeScene?.() ?? null
  }

  termsAccepted(): boolean | null {
    return this.win?.__bevyTermsAccepted?.() ?? null
  }

  ready(): boolean {
    return typeof this.win?.engine_console_command === 'function'
  }

  async waitReady(timeoutMs = 90_000): Promise<void> {
    const start = performance.now()
    while (!this.ready()) {
      if (performance.now() - start > timeoutMs) {
        throw new Error('engine RPC did not become ready in time')
      }
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  async command(line: string): Promise<string> {
    await this.waitReady()
    return this.win!.engine_console_command!(line)
  }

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
