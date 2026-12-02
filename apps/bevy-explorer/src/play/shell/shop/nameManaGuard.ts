import { decodeEventLog, parseAbiItem, toHex, type Hex } from 'viem'
import { CHAIN } from '@shop/model/chain'
import { landNetwork } from '@shop/land/contracts'
import { nameManaCalls } from '@shop/names/mana'
import { nameTokenIdOf } from '@shop/names/name'
import type { Eip1193Provider } from '@ui/data/auth/wallet'
import { RefusedBeforeWallet } from './walletGuard'
import { requireChain } from '@ui/shop/wallet/chain'
import { type NameRecord, TX_HASH } from './nameManaJournal'

const network = landNetwork(CHAIN.ETHEREUM)
const registered = parseAbiItem('event NameRegistered(address indexed caller,address indexed beneficiary,bytes32 indexed labelHash,string subdomain,uint256 createdDate)')
const refuse = () => new RefusedBeforeWallet('Your Ethereum NAME purchase changed before it reached the wallet.')

/** A single reviewed direct call. No wallet-supplied or HUD-supplied transaction fields are forwarded. */
export async function sendNameHandoff(op: NameRecord, provider: Eip1193Provider, current: () => boolean) {
  const h = op.handoffs.at(-1)
  if (!h || h.hash || h.outcome !== 'pending') throw refuse()
  const call = nameManaCalls(CHAIN.ETHEREUM, op.name, op.buyer)[h.step]
  if (h.to !== call.to || h.data !== call.data || h.value !== '0x0') throw refuse()
  try {
    await requireChain(provider, CHAIN.ETHEREUM)
    const accounts = await provider.request({ method: 'eth_accounts' })
    if (!Array.isArray(accounts) || accounts[0]?.toLowerCase() !== op.buyer || !current()) throw refuse()
  } catch { throw refuse() }
  const hash = await provider.request({ method: 'eth_sendTransaction', params: [{ from: op.buyer, chainId: '0x1', ...call }] })
  if (typeof hash !== 'string' || !TX_HASH.test(hash)) throw new Error('The wallet returned no Ethereum transaction hash.')
  return hash.toLowerCase()
}

export type NameReadRpc = (method: 'eth_getBlockByNumber' | 'eth_getTransactionReceipt', params: unknown[]) => Promise<unknown>
const object = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
const eq = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
const quantity = (v: unknown): bigint | null => typeof v === 'string' && /^0x(0|[1-9a-f][0-9a-f]*)$/i.test(v) ? BigInt(v) : null

/** Only the hash saved from this request's own response can settle its step. */
export async function nameEvidence(op: NameRecord, rpc: NameReadRpc): Promise<'pending' | 'reverted' | 'confirmed'> {
  const h = op.handoffs.at(-1)
  if (!h?.hash || h.outcome !== 'pending') return 'pending'
  const hash = h.hash
  const receipt = object(await rpc('eth_getTransactionReceipt', [hash]))
  if (!receipt || !eq(receipt.transactionHash, hash)) return 'pending'
  const height = quantity(receipt.blockNumber)
  const index = quantity(receipt.transactionIndex)
  if (height === null || index === null || index > BigInt(Number.MAX_SAFE_INTEGER) || typeof receipt.blockHash !== 'string' || !TX_HASH.test(receipt.blockHash)) return 'pending'
  const head = object(await rpc('eth_getBlockByNumber', ['finalized', false]))
  const finalized = quantity(head?.number)
  if (finalized === null || finalized < height) return 'pending'
  const block = object(await rpc('eth_getBlockByNumber', [receipt.blockNumber, true]))
  if (!block || quantity(block.number) !== height || !eq(block.hash, receipt.blockHash) || !Array.isArray(block.transactions)) return 'pending'
  const tx = object(block.transactions[Number(index)])
  if (!tx || !eq(tx.hash, hash) || !eq(tx.blockHash, receipt.blockHash) || quantity(tx.blockNumber) !== height || quantity(tx.transactionIndex) !== index ||
      !eq(tx.from, op.buyer) || !eq(tx.to, h.to) || !eq(tx.input, h.data) || quantity(tx.value) !== 0n) return 'pending'
  if (receipt.status === '0x0') return 'reverted'
  if (receipt.status !== '0x1') return 'pending'
  if (h.step === 'approve') return 'confirmed'
  const labelHash = toHex(BigInt(nameTokenIdOf(op.name)), { size: 32 })
  if (!Array.isArray(receipt.logs)) return 'pending'
  const delivered = receipt.logs.some((value: unknown) => {
    const log = object(value)
    if (!log || log.removed === true || !eq(log.address, network.nameRegistrar) || !eq(log.transactionHash, hash) ||
        !eq(log.blockHash, receipt.blockHash as string) || quantity(log.blockNumber) !== height || quantity(log.transactionIndex) !== index ||
        !Array.isArray(log.topics) || log.topics.length !== 4 || typeof log.data !== 'string') return false
    try {
      const { args } = decodeEventLog({ abi: [registered], topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex })
      return eq(args.caller, network.nameController) && eq(args.beneficiary, op.buyer) && eq(args.labelHash, labelHash) && args.subdomain === op.name
    } catch { return false }
  })
  return delivered ? 'confirmed' : 'pending'
}
