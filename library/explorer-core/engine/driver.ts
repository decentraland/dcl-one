import type { AuthIdentity } from '../features/auth/sso'
import type { LaunchHostOptions } from './engineRpc'
import type { PageToScene, SceneToPage } from './protocol'

export interface NewAccountPick {
  name: string
  look: number
}

export function newAccountFlags(pick?: NewAccountPick): string {
  if (pick == null) return ''
  const name = /^[A-Za-z0-9]{1,15}$/.test(pick.name) ? ` --name ${pick.name}` : ''
  return `${name} --look ${Math.floor(pick.look)}`
}

export interface LoginDriver {
  getPreviousLogin(): Promise<{ userId: string | null }>
  loginPrevious(defaultOnError?: boolean): Promise<unknown>
  loginGuest(): Promise<void>
  loginPersistentGuest?(pick?: NewAccountPick): Promise<string | void>
  emailAvailable?: boolean
  emailSendCode?(email: string): Promise<void>
  emailVerify?(email: string, code: string): Promise<AuthIdentity>
  loginEmail?(identity: AuthIdentity): Promise<void>
  loginCancel(): Promise<void>
  logout(forget?: boolean): Promise<void>
  loginWithIdentity(identity: AuthIdentity, defaultOnError?: boolean, guest?: boolean, pick?: NewAccountPick): Promise<void>
  jumpIn(defaultOnError?: boolean): Promise<string | void>
  /** Fresh sign-in through the engine's remote-wallet flow (SystemApi.loginNew): the engine
   *  opens the auth site in the user's external browser and streams back a verification code
   *  as a 'loginCode' message; resolves when the user approves there. Only the bridge backends
   *  implement it — its absence means fresh sign-in is the web shell's: a same-origin auth
   *  redirect, or its own wallet sign-in where the origin has no auth site. */
  loginNew?(): Promise<void>
  send(msg: PageToScene): void
  on(fn: (msg: SceneToPage) => void): () => void
  dispose(): void
  renderBusy?(): boolean
  engineReady?(): boolean
  expectBridge?(): void
  bridgeReady?(): boolean
  loadProgress?(): number
  loadStep?(): string | null
  enginePanic?(): { message: string } | null
  clearEnginePanic?(): void
  rearmCrashWatchdog?(): void
  launch?(realm?: string, position?: string, host?: LaunchHostOptions): void
  homeScene?(): { realm: string | null; parcel: string; pinned: boolean } | null
  termsAccepted?(): boolean | null
  command?(line: string): Promise<string>
}
