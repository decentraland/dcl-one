// What the sign-in screens say when the shell's own wallet sign-in came to nothing. The shell signs
// in with the browser wallet where its origin has no sign-in page (@explorer-core/shell/walletLogin).
import type { WalletLoginErrorCode } from '@explorer-core/shell/walletLogin'

export const WALLET_LOGIN_ERROR: Record<WalletLoginErrorCode, string> = {
  'no-wallet': 'No browser wallet was found. Install MetaMask and try again.',
  declined: 'The wallet request was declined.',
  unsupported: 'This sign-in option is not available on this page. Use MetaMask or Coinbase instead.',
  failed: 'Could not sign in with the wallet. Try again in a moment.'
}

export function walletLoginError(code: unknown): string {
  return Object.hasOwn(WALLET_LOGIN_ERROR, code as string) ? WALLET_LOGIN_ERROR[code as WalletLoginErrorCode] : WALLET_LOGIN_ERROR.failed
}
