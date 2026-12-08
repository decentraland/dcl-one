import type { LoginFlow } from '../session/useEngineSession'

export type StartupScreen =
  | 'splash'
  | 'guestOrSignUp'
  | 'browserSignIn'

export function startupScreen(flow: Pick<LoginFlow, 'status' | 'authPending' | 'error'>): StartupScreen {
  if (flow.authPending) return 'browserSignIn'
  if (flow.status === 'loading' || (flow.status === 'reuse-login-or-new' && flow.error == null)) return 'splash'
  return 'guestOrSignUp'
}
