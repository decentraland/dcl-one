// One shell checkout holds the buyer's mainnet MANA allowance to the NAME controller until its last
// wallet request is resolved. Different labels use identical approvals, so they share the same lock.
import { nameManaCalls } from '@shop/names/mana'
import { landNetwork } from '@shop/land/contracts'
import { NAME_PRICE_IN_WEI, nameTokenIdOf } from '@shop/names/name'
import { CHAIN } from '@shop/model/chain'
import { ADDRESS, NAME, shopBusy, type ShopNameOperation } from '@dcl/one-ui/apps/shop/shopProtocol'
import { webLock } from '../webLock'

const network = landNetwork(CHAIN.ETHEREUM)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const TX_HASH = /^0x[0-9a-fA-F]{64}$/
export type NameStep = 'approve' | 'register'
type StepOutcome = 'pending' | 'confirmed' | 'reverted' | 'rejected'
export interface NameHandoff {
  id: string
  step: NameStep
  to: string
  data: string
  value: '0x0'
  hash: string | null
  outcome: StepOutcome
}
export interface NameRecord {
  v: 1
  chain: 1
  method: 'mana'
  id: string
  buyer: string
  name: string
  label: string
  tokenId: string
  token: string
  spender: string
  registrar: string
  price: string
  createdAt: number
  handoffs: NameHandoff[]
  ended: boolean
}

export function nameState(op: NameRecord): ShopNameOperation['state'] {
  const last = op.handoffs.at(-1)
  if (last?.outcome === 'pending') return 'pending'
  if (last?.outcome === 'reverted') return 'failed'
  if (last?.outcome === 'rejected' || op.ended) return 'cancelled'
  if (last?.step === 'register' && last.outcome === 'confirmed') return 'succeeded'
  return 'reviewing'
}

export function nameSnapshot(op: NameRecord): ShopNameOperation & { createdAt: number } {
  const hash = op.handoffs.find(step => step.step === 'register')?.hash
  return { v: 1, buyer: op.buyer, operation: op.id, mode: 'live', name: op.name, items: [], state: nameState(op), createdAt: op.createdAt, ...(hash ? { txHash: hash } : {}) }
}

const holds = (op: NameRecord) => ['reviewing', 'pending'].includes(nameState(op))
export class NameJournalError extends Error {}
const storageError = () => new NameJournalError('This browser couldn’t read or save your Ethereum NAME purchase.')
function prefix(buyer: string): string {
  if (!ADDRESS.test(buyer) || buyer !== buyer.toLowerCase()) throw storageError()
  return `dcl:shop:name-mana:v1:1:${buyer}:${network.mana}:${network.nameController}:`
}
function validate(op: NameRecord, buyer: string, id: string): void {
  if (op?.v !== 1 || op.method !== 'mana' || op.chain !== 1 || op.buyer !== buyer || !UUID.test(id) || op.id !== id ||
      typeof op.name !== 'string' || !NAME.test(op.name) || op.label !== op.name.toLowerCase() || op.tokenId !== nameTokenIdOf(op.name) ||
      op.token !== network.mana || op.spender !== network.nameController || op.registrar !== network.nameRegistrar || op.price !== NAME_PRICE_IN_WEI ||
      !Number.isSafeInteger(op.createdAt) || typeof op.ended !== 'boolean' || !Array.isArray(op.handoffs) || op.handoffs.length > 2) throw storageError()
  const calls = nameManaCalls(1, op.name, buyer)
  for (const [i, h] of op.handoffs.entries()) {
    if (!h || typeof h.id !== 'string' || !UUID.test(h.id) || (h.step !== 'approve' && h.step !== 'register') ||
        h.to !== calls[h.step].to || h.data !== calls[h.step].data || h.value !== '0x0' ||
        (h.hash !== null && (typeof h.hash !== 'string' || !TX_HASH.test(h.hash))) ||
        !['pending', 'confirmed', 'rejected', 'reverted'].includes(h.outcome) ||
        ((h.outcome === 'confirmed' || h.outcome === 'reverted') && h.hash === null) ||
        (h.outcome === 'rejected' && h.hash !== null) ||
        (i === 1 && (h.step !== 'register' || op.handoffs[0].step !== 'approve' || op.handoffs[0].outcome !== 'confirmed' || h.id === op.handoffs[0].id))) throw storageError()
  }
  if (op.ended && op.handoffs.some(h => h.step !== 'approve' || h.outcome !== 'confirmed')) throw storageError()
}

export function nameManaJournal(storage: () => Storage | null, locks: () => LockManager | null) {
  function list(buyer: string): NameRecord[] {
    const s = storage()
    if (!s) throw storageError()
    const base = prefix(buyer)
    const result: NameRecord[] = []
    for (let i = 0; i < s.length; i++) {
      const key = s.key(i)
      if (!key?.startsWith(base)) continue
      const record = JSON.parse(s.getItem(key) ?? 'null') as NameRecord
      validate(record, buyer, key.slice(base.length))
      result.push(record)
    }
    if (result.filter(holds).length > 1) throw storageError()
    return result
  }
  function save(op: NameRecord) {
    validate(op, op.buyer, op.id)
    const s = storage()
    const key = prefix(op.buyer) + op.id
    const raw = JSON.stringify(op)
    try {
      s?.setItem(key, raw)
      if (s?.getItem(key) !== raw) throw storageError()
    } catch { throw storageError() }
  }
  async function locked<T>(buyer: string, use: (rows: NameRecord[]) => T | Promise<T>): Promise<T> {
    const release = await webLock(locks() ?? undefined, prefix(buyer), true)
    if (!release) throw storageError()
    try { return await use(list(buyer)) } finally { release() }
  }
  return {
    read: (buyer: string) => locked(buyer, rows => rows),
    async handoff(input: { buyer: string; name: string; id: string; attempt: string; now: number }, decide: () => Promise<NameStep>) {
      return locked(input.buyer, async rows => {
        const { buyer, name, id, attempt, now } = input
        const held = rows.find(holds)
        if (held && (held.id !== id || held.name !== name || nameState(held) === 'pending')) throw shopBusy()
        const previous = rows.find(row => row.id === id)
        if (previous && previous !== held) throw shopBusy()
        const step = await decide()
        if (held?.handoffs.length && step !== 'register') throw new Error('The previous approval is no longer sufficient. End this checkout and review again.')
        const record: NameRecord = held ?? { v: 1, chain: 1, method: 'mana', id, buyer, name, label: name.toLowerCase(),
          tokenId: nameTokenIdOf(name), token: network.mana, spender: network.nameController, registrar: network.nameRegistrar,
          price: NAME_PRICE_IN_WEI, createdAt: now, handoffs: [], ended: false }
        record.handoffs.push({ id: attempt, step, ...nameManaCalls(1, name, buyer)[step], value: '0x0', hash: null, outcome: 'pending' })
        save(record)
        return record
      })
    },
    async update(buyer: string, id: string, attempt: string, change: { hash: string } | { outcome: Exclude<StepOutcome, 'pending'>; hash: string | null }) {
      return locked(buyer, rows => {
        const op = rows.find(row => row.id === id)
        const h = op?.handoffs.at(-1)
        if (!op || !h || h.id !== attempt || h.outcome !== 'pending') return undefined
        if ('outcome' in change) {
          if (h.hash !== change.hash) return undefined
          h.outcome = change.outcome
        } else {
          if (h.hash && h.hash !== change.hash) throw storageError()
          h.hash = change.hash
        }
        save(op)
        return op
      })
    },
    async endApproval(buyer: string, id: string) {
      return locked(buyer, rows => {
        const op = rows.find(row => row.id === id)
        if (!op || nameState(op) !== 'reviewing') throw shopBusy()
        op.ended = true
        save(op)
        return op
      })
    },
  }
}
