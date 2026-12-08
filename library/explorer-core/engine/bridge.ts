
import { createEmailIdentity, createGuestIdentity } from '../features/auth/guest'
import { encodeIdentity, type AuthIdentity } from '../features/auth/sso'
import type { GuestWallet } from '../features/auth/thirdweb'
import { BridgeChannel } from './bridgeChannel'
import { newAccountFlags, type LoginDriver, type NewAccountPick } from './driver'
import {
  bridgeChannelName,
  type LoginPreviousResult,
  type PageToScene,
  type PreviousLogin,
  type RpcMethod,
  type RpcRequest,
  type SceneToPage
} from './protocol'

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }

// Local reads/actions only: sign-ins wait on the network or the user's external browser.
const QUICK_RPC_TIMEOUT_MS: Partial<Record<RpcMethod, number>> = {
  getPreviousLogin: 10_000,
  loginCancel: 10_000,
  logout: 10_000,
  guestSession: 10_000
}

const SCENE_RPCS: ReadonlySet<RpcMethod> = new Set(['guestLogin', 'guestSign', 'guestSession', 'emailStart', 'emailComplete'])

export class BridgeClient implements LoginDriver {
  private readonly ch: BridgeChannel
  private readonly pending = new Map<string, Pending>()
  private readonly listeners = new Set<(msg: SceneToPage) => void>()

  constructor(channel: string = bridgeChannelName()) {
    this.ch = new BridgeChannel(
      channel,
      (msg) => this.handle(msg),
      () => this.handle({ kind: 'bridgeUnavailable' })
    )
  }

  getPreviousLogin(): Promise<PreviousLogin> {
    return this.rpc<PreviousLogin>('getPreviousLogin')
  }

  loginPrevious(): Promise<LoginPreviousResult> {
    return this.rpc<LoginPreviousResult>('loginPrevious')
  }

  loginGuest(): Promise<void> {
    return this.rpc<void>('loginGuest')
  }

  // Native: the bridge scene makes the thirdweb calls and keeps the session id (the page's cef:// origin is not one thirdweb accepts); the identity then goes in through the engine console.
  async loginPersistentGuest(pick?: NewAccountPick): Promise<void> {
    if (!('engine_console_command' in window)) return this.loginGuest()
    const identity = await createGuestIdentity({
      login: (sessionId) => this.rpc<GuestWallet>('guestLogin', { sessionId }),
      sign: (token, message) => this.rpc<string>('guestSign', { token, message }),
      keptSessionId: () => this.rpc<string | null>('guestSession')
    })
    await this.command(`/login_identity ${encodeIdentity(identity)} --guest${newAccountFlags(pick)}`)
  }

  // Native email sign-in: as for the guest, the bridge scene makes the thirdweb calls and this page builds the identity, which goes in through the engine console.
  emailSendCode(email: string): Promise<void> {
    return this.rpc<void>('emailStart', { email })
  }

  emailVerify(email: string, code: string): Promise<AuthIdentity> {
    return createEmailIdentity(
      {
        complete: (e, c) => this.rpc<GuestWallet>('emailComplete', { email: e, code: c }),
        sign: (token, message) => this.rpc<string>('guestSign', { token, message })
      },
      email,
      code
    )
  }

  async loginEmail(identity: AuthIdentity): Promise<void> {
    if (!('engine_console_command' in window)) return this.loginWithIdentity(identity)
    await this.command(`/login_identity ${encodeIdentity(identity)}`)
  }

  loginCancel(): Promise<void> {
    return this.rpc<void>('loginCancel')
  }

  // Forgetting the stored login has no bridge rpc: the engine console carries it. The mock has none.
  async logout(forget?: boolean): Promise<void> {
    if (forget === true && 'engine_console_command' in window) {
      await this.command('/logout --forget')
      return
    }
    return this.rpc<void>('logout')
  }

  loginWithIdentity(_identity: AuthIdentity): Promise<void> {
    return this.rpc<void>('loginIdentity')
  }

  // "Jump in": reuse the existing login. The engine (BevyApi) has no log-in-with-raw-identity surface — only `loginPrevious` — so jump-in maps to that.
  async jumpIn(defaultOnError = false): Promise<void> {
    // The scene's loginPrevious can't carry the flag; the engine console can.
    if (defaultOnError) {
      await this.command('/login_previous --default-on-error')
      return
    }
    const r = await this.rpc<LoginPreviousResult>('loginPrevious')
    if (r && r.success === false) throw new Error(r.error || 'Could not reuse your login')
  }

  async loginNew(): Promise<void> {
    const r = await this.rpc<LoginPreviousResult>('loginNew')
    if (r && r.success === false) throw new Error(r.error || 'Sign-in failed')
    // An account signing in keeps the guest's wallet session for Play as guest, as unity-explorer does.
  }

  send(msg: PageToScene): void {
    this.ch.send(msg)
  }

  expectBridge(): void {
    this.ch.expectReady()
  }

  bridgeReady(): boolean {
    return this.ch.isReady()
  }

  on(fn: (msg: SceneToPage) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  dispose(): void {
    this.ch.close()
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('bridge closed'))
    }
    this.pending.clear()
    this.listeners.clear()
  }

  command(line: string): Promise<string> {
    const run = (window as Window & { engine_console_command?: (line: string) => Promise<string> }).engine_console_command
    return run ? run(line) : Promise.reject(new Error('engine console not available'))
  }

  private rpc<T>(method: RpcMethod, params?: Record<string, string>): Promise<T> {
    const id = crypto.randomUUID()
    return new Promise<T>((resolve, reject) => {
      const limit = QUICK_RPC_TIMEOUT_MS[method]
      const timer = limit == null ? undefined : setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`bridge rpc ${method} timed out`))
      }, limit)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      // The engine's boot shim answers the login rpcs before any bridge scene exists, so they skip the handshake queue rather than gating the login screen on a scene sign-in does not involve.
      const msg: RpcRequest = { kind: 'rpc:req', id, method, params }
      if (SCENE_RPCS.has(method)) this.ch.send(msg)
      else this.ch.sendNow(msg)
    })
  }

  private handle(msg: SceneToPage): void {
    if (msg.kind === 'rpc:res') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.value)
      else p.reject(new Error(msg.error ?? 'bridge rpc failed'))
      return
    }
    this.listeners.forEach((fn) => fn(msg))
  }
}
