
import { encodeIdentity, getLogin, rootAddress, type AuthIdentity, type StoredLogin } from '../features/auth/sso'
import { trackGuestWalletCreation } from '../features/auth/guestWalletEvent'
import type { GuestLogin } from '../features/auth/guest'
import { attachEngine, launchAnalytics } from '../lib/analytics'
import { inShell, shellRequest } from '../lib/shell'
import { newAccountFlags, type LoginDriver, type NewAccountPick } from './driver'
import type { EngineRpc, LaunchHostOptions } from './engineRpc'
import { BridgeChannel } from './bridgeChannel'
import { bridgeChannelName, type PageToScene, type SceneToPage } from './protocol'

const CREATE_GUEST_TIMEOUT_MS = 30_000

export class EngineDriver implements LoginDriver {
  private readonly ch: BridgeChannel
  private readonly listeners = new Set<(msg: SceneToPage) => void>()

  constructor(protected readonly rpc: EngineRpc) {
    this.ch = new BridgeChannel(
      bridgeChannelName(),
      (msg) => {
        this.emit(msg)
      },
      () => this.emit({ kind: 'bridgeUnavailable' })
    )
  }

  async getPreviousLogin(): Promise<{ userId: string | null }> {
    // The engine has no console command to query a saved login, but a same-domain SSO identity in localStorage is exactly that — a previous login we can hand back via `/login_identity`.
    const login = await getLogin()
    return { userId: login ? rootAddress(login.identity) : null }
  }

  async loginPrevious(defaultOnError?: boolean): Promise<unknown> {
    const flag = defaultOnError === true ? ' --default-on-error' : ''
    return this.rpc.command(`/login_previous${flag}`)
  }

  async loginGuest(): Promise<void> {
    await this.rpc.command('/login_guest')
  }

  // The shell creates the guest account and keeps it, key included, like a sign-in; the engine gets the public identity and signs through the shell.
  async loginPersistentGuest(pick?: NewAccountPick): Promise<string | void> {
    if (!inShell) return this.loginGuest()
    const login = await trackGuestWalletCreation(() => shellRequest<GuestLogin>('createGuest', undefined, CREATE_GUEST_TIMEOUT_MS))
    await this.loginWithIdentity(login.identity, false, true, pick)
    return rootAddress(login.identity)
  }

  readonly emailAvailable = inShell
  async emailSendCode(email: string): Promise<void> {
    if (!inShell) throw new Error('email sign-in needs the Explorer page')
    await shellRequest('emailStart', { email })
  }

  async emailVerify(email: string, code: string): Promise<AuthIdentity> {
    if (!inShell) throw new Error('email sign-in needs the Explorer page')
    return (await shellRequest<StoredLogin>('emailLogin', { email, code }, CREATE_GUEST_TIMEOUT_MS)).identity
  }

  async loginEmail(identity: AuthIdentity): Promise<void> {
    await this.loginWithIdentity(identity, false, false)
  }

  async loginCancel(): Promise<void> {
  }

  async logout(forget?: boolean): Promise<void> {
    await this.rpc.command(forget === true ? '/logout --forget' : '/logout')
  }

  // The engine fetches the profile from the catalyst it boots with, the one the auth site deploys a new account's to and the page asks before signing in (useStoredProfile).
  async loginWithIdentity(identity: AuthIdentity, defaultOnError?: boolean, guest?: boolean, pick?: NewAccountPick): Promise<void> {
    const flag =
      (defaultOnError === true ? ' --default-on-error' : '') +
      (guest === true ? ' --guest' : '') +
      newAccountFlags(pick)
    await this.rpc.command(`/login_identity ${encodeIdentity(identity)}${flag}`)
  }

  async jumpIn(defaultOnError?: boolean): Promise<string | void> {
    const login = await getLogin()
    if (login == null) {
      await this.loginPrevious(defaultOnError)
      return
    }
    await this.loginWithIdentity(login.identity, defaultOnError, login.guest === true)
    return rootAddress(login.identity)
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
    this.listeners.clear()
  }

  renderBusy(): boolean {
    return this.rpc.renderBusy()
  }

  engineReady(): boolean {
    // Ready-to-launch (WASM compiled + GPU warm), not console-ready — the console only comes up after launch.
    return this.rpc.readyToLaunch()
  }

  loadProgress(): number {
    return this.rpc.loadProgress()
  }

  loadStep(): string | null {
    return this.rpc.loadStep()
  }

  enginePanic(): { message: string } | null {
    return this.rpc.enginePanic()
  }

  clearEnginePanic(): void {
    this.rpc.clearEnginePanic()
  }

  rearmCrashWatchdog(): void {
    this.rpc.rearmCrashWatchdog()
  }

  launch(realm?: string, position?: string, host?: LaunchHostOptions): void {
    this.rpc.launch(realm, position, { ...host, ...launchAnalytics() })
    attachEngine((line) => this.rpc.command(line))
  }

  homeScene(): { realm: string | null; parcel: string; pinned: boolean } | null {
    return this.rpc.homeScene()
  }

  termsAccepted(): boolean | null {
    return this.rpc.termsAccepted()
  }

  command(line: string): Promise<string> {
    return this.rpc.command(line)
  }

  private emit(msg: SceneToPage): void {
    this.listeners.forEach((fn) => fn(msg))
  }
}
