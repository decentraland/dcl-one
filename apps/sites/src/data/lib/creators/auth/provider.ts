import { config } from '../config'
import { WrongAccountError } from '../walletErrors'
import type { Session } from './auth'

const toHex = (value: number) => `0x${value.toString(16)}`

// Wallets that don't know the chain yet (EIP-3085) answer a switch with 4902 and need it added first. Only this
// environment's Polygon is ever added; its details live in the env config.
function addChainParams(chainId: number): object | undefined {
  if (chainId !== Number(config.get('MATIC_CHAIN_ID'))) return undefined
  return {
    chainId: toHex(chainId),
    chainName: config.get('MATIC_CHAIN_NAME'),
    nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
    rpcUrls: [config.get('MATIC_RPC_URL')],
    blockExplorerUrls: [config.get('MATIC_EXPLORER_URL')]
  }
}

// MetaMask mobile wraps the 4902 in an internal error.
function isUnknownChain(error: unknown): boolean {
  const { code, data } = (error ?? {}) as { code?: number; data?: { originalError?: { code?: number } } }
  return code === 4902 || data?.originalError?.code === 4902
}

export async function switchWalletChain(session: Session, chainId: number): Promise<void> {
  try {
    await session.provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: toHex(chainId) }]
    })
  } catch (error) {
    const add = addChainParams(chainId)
    if (!isUnknownChain(error) || !add) throw error
    await session.provider.request({ method: 'wallet_addEthereumChain', params: [add] })
  }
}

// Wallets answer in hex, as EIP-1193 says, but some answer a number or a decimal string.
function toChainId(raw: unknown): number {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : 0
  if (typeof raw === 'string' && /^0x[0-9a-fA-F]+$/.test(raw)) {
    const parsed = Number(BigInt(raw))
    return Number.isSafeInteger(parsed) ? parsed : 0
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return 0
}

export async function readWalletChainId(session: Session): Promise<number> {
  const raw = await session.provider.request({ method: 'eth_chainId', params: [] })
  const parsed = toChainId(raw)
  if (parsed <= 0) throw new Error(`Wallet answered eth_chainId with an unusable value: ${String(raw)}`)
  return parsed
}

export function subscribeWalletChain(session: Session, onChange: () => void): () => void {
  const wallet = session.provider
  if (!wallet.on || !wallet.removeListener) return () => undefined
  wallet.on('chainChanged', onChange)
  wallet.on('accountsChanged', onChange)
  return () => {
    wallet.removeListener?.('chainChanged', onChange)
    wallet.removeListener?.('accountsChanged', onChange)
  }
}

export async function requireAccount(session: Session): Promise<void> {
  const accounts = (await session.provider.request({ method: 'eth_accounts', params: [] })) as string[]
  const active = (accounts[0] ?? '').toLowerCase()
  if (active !== session.address.toLowerCase()) throw new WrongAccountError(session.address, active)
}
