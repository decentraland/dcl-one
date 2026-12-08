const WALLET_REJECTION_CODE = 4001
const WALLET_REJECTION_PATTERN = /user rejected|user denied|rejected the request/i
const MAX_CAUSES = 10

/** The error and its causes, outermost first: chain libraries wrap the wallet's own error, so its code sits deeper. */
export function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current = error
  while (current !== undefined && current !== null && chain.length < MAX_CAUSES && !chain.includes(current)) {
    chain.push(current)
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return chain
}

export function isWalletRejection(error: unknown): boolean {
  return errorChain(error).some(link => {
    const message = link instanceof Error ? link.message : String(link)
    const code = (link as { code?: unknown }).code
    return code === WALLET_REJECTION_CODE || code === 'ACTION_REJECTED' || WALLET_REJECTION_PATTERN.test(message)
  })
}

export class WrongChainError extends Error {
  constructor(
    public expected: number,
    public actual: number
  ) {
    super(`The wallet is on chain ${actual}, not ${expected}`)
    this.name = 'WrongChainError'
  }
}

export class WrongAccountError extends Error {
  constructor(
    public expected: string,
    public actual: string
  ) {
    super(`The wallet's active account is ${actual}, not ${expected}`)
    this.name = 'WrongAccountError'
  }
}

export function isWalletStateError(error: unknown): boolean {
  return errorChain(error).some(link => link instanceof WrongAccountError || link instanceof WrongChainError)
}

export function isExpectedWalletError(error: unknown): boolean {
  return isWalletRejection(error) || isWalletStateError(error)
}
