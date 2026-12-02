import { http } from 'viem'
import { catalystBase } from '@web-core/catalyst/client'
import type { Eip1193Provider } from '@ui/data/auth/wallet'
import { accountCodeKind, isWalletRefusal, RefusedBeforeWallet } from './walletGuard'
import { settlementChainId, ethereumChainId } from '@ui/shop/checkout/chain/config'
import { rpcReader } from '@ui/shop/land/evm'
import { readBannedNames } from '@ui/shop/names/reads'
import { readChainId, requestChainSwitch } from '@ui/shop/wallet/chain'
import { checkNameController, readNameManaTerms, InsufficientManaError, NameTakenError } from '@shop/names/mana'
import { CHAIN } from '@shop/model/chain'
import { NAME_PRICE_WEI } from '@shop/names/name'
import { SHOP_EVENT, shopBusy, type ShopBuyNameRequest, type ShopOperationEvent, type ShopOperationState } from '@dcl/one-ui/apps/shop/shopProtocol'
import { nameEvidence, sendNameHandoff, type NameReadRpc } from './nameManaGuard'
import { InsufficientNameApproval, NameJournalError, nameManaJournal, nameSnapshot, nameState, type NameRecord } from './nameManaJournal'
import type { DialogSlot } from './purchase'

type Session = { buyer: string; login: string }
type Context = {
  session(): Session | null
  sender(buyer: string): Eip1193Provider | null
  enabled(): boolean
  refresh(): Promise<void>
  code(buyer: string): Promise<string>
  balance(buyer: string): Promise<bigint>
  storage(): Storage | null
  locks(): LockManager | null
  slot: DialogSlot
  busy(): boolean
  post(event: ShopOperationEvent): void
  id(): string
  now(): number
}

export function productionNameManaBuild() {
  return import.meta.env?.VITE_SHOP_NAME_ETHEREUM_MANA === 'true' && import.meta.env?.VITE_SHOP_CHAIN_ID === '137' &&
    settlementChainId() === CHAIN.POLYGON && ethereumChainId() === CHAIN.ETHEREUM
}

class NameReviewError extends Error {}

async function liveTerms(buyer: string, name: string) {
  const signal = AbortSignal.timeout(10_000)
  const banned = await readBannedNames(signal, { strict: true })
  if (banned.includes(name.toLowerCase())) throw new NameReviewError('This NAME is unavailable. Choose another.')
  const base = rpcReader(CHAIN.ETHEREUM)
  const reader = { chainId: CHAIN.ETHEREUM, call: (to: string, data: `0x${string}`) => base.call(to, data, signal) }
  await checkNameController(CHAIN.ETHEREUM, reader)
  return readNameManaTerms({ buyer, name, reader, chainId: CHAIN.ETHEREUM })
}
const readMainnet: NameReadRpc = (method, params) =>
  http(`${catalystBase()}/rpc/mainnet`, { timeout: 10_000, retryCount: 0 })({}).request({ method, params } as never)

export function createLiveNamePurchase(ctx: Context, terms = liveTerms, rpc = readMainnet) {
  const journal = nameManaJournal(ctx.storage, ctx.locks)
  const current = (session: Session) => {
    const active = ctx.session()
    return active?.login === session.login && active.buyer === session.buyer
  }
  const eligible = async (session: Session, provider: Eip1193Provider | null) => {
    if (!provider || !current(session) || !ctx.enabled() || ctx.sender(session.buyer) !== provider) return false
    const code = await ctx.code(session.buyer)
    return accountCodeKind(code) === 'eoa' && current(session) && ctx.enabled() && ctx.sender(session.buyer) === provider
  }
  const publish = (record: NameRecord) => {
    if (ctx.session()?.buyer === record.buyer) ctx.post({ ...nameSnapshot(record), type: SHOP_EVENT })
  }
  const watching = new Set<string>()
  const openViews = new WeakMap<object, { id: string; display(record: NameRecord): Promise<void> }>()
  function watch(record: NameRecord) {
    if (!record.handoffs.at(-1)?.hash || nameState(record) !== 'pending' || watching.has(record.id)) return
    watching.add(record.id)
    window.setTimeout(async () => {
      try {
        if (ctx.session()?.buyer !== record.buyer) return
        const fresh = (await journal.read(record.buyer)).find(op => op.id === record.id)
        if (!fresh) return
        const updated = await reconcile(fresh)
        if (nameState(updated) !== 'pending') {
          const owner = ctx.slot.holder()
          const view = owner && openViews.get(owner)
          if (view?.id === updated.id) await view.display(updated)
          return
        }
      } catch {
        // A temporary read failure leaves the bound transaction pending.
      } finally { watching.delete(record.id) }
      watch(record)
    }, 15_000)
  }
  async function reconcile(record: NameRecord) {
    const h = record.handoffs.at(-1)
    if (!h?.hash || h.outcome !== 'pending') return record
    const outcome = await nameEvidence(record, rpc).catch(() => 'pending' as const)
    if (outcome === 'pending') return record
    const updated = await journal.update(record.buyer, record.id, h.id, { hash: h.hash, outcome })
    if (updated) {
      publish(updated)
      return updated
    }
    return (await journal.read(record.buyer)).find(row => row.id === record.id) ?? record
  }
  // Keep the original wallet answer available for another storage attempt while this page lives.
  // The possibly-sent checkpoint already survives a reload even if saving the hash never succeeds.
  type Binding = { buyer: string; id: string; attempt: string; hash: string }
  const bindings = new Map<string, Binding>()
  async function bind(answer: Binding) {
    const saved = await journal.update(answer.buyer, answer.id, answer.attempt, { hash: answer.hash }) ??
      (await journal.read(answer.buyer)).find(op => op.id === answer.id)
    if (saved?.handoffs.some(h => h.id === answer.attempt && h.hash === answer.hash)) bindings.delete(answer.attempt)
    return saved
  }
  // One retry timer per original wallet answer. Persist it even if the dialog closed or
  // the user switched accounts; publish only to the buyer who owns the record.
  function retryBinding(answer: Binding) {
    if (bindings.get(answer.attempt) !== answer) return
    window.setTimeout(async () => {
      if (bindings.get(answer.attempt) !== answer) return
      try {
        const saved = await bind(answer)
        if (saved && !bindings.has(answer.attempt)) {
          publish(saved)
          watch(saved)
        }
      } catch {
        // The pre-handoff record continues to hold the grant until storage recovers.
      }
      retryBinding(answer)
    }, 15_000)
  }
  async function checkStatus(session: Session) {
    for (const answer of bindings.values()) {
      if (answer.buyer === session.buyer) await bind(answer).catch(() => undefined)
    }
    const rows = await journal.read(session.buyer)
    const result = await Promise.all(rows.map(reconcile))
    if (!current(session)) throw new Error('Your sign-in changed.')
    result.forEach(watch)
    return result
  }
  return {
    peek(buyer: string) {
      const rows = journal.peek(buyer)
      rows.forEach(watch)
      return rows
    },
    async status(session: Session) {
      const rows = await journal.read(session.buyer, false)
      if (!current(session)) throw new Error('Your sign-in changed.')
      rows.forEach(watch)
      return rows
    },
    async eligible() {
      const session = ctx.session()
      return session !== null && await eligible(session, ctx.sender(session.buyer)).catch(() => false)
    },
    async buy(req: ShopBuyNameRequest) {
      if (req.mode !== 'live' || req.method !== 'mana') throw new Error('Unsupported NAME purchase')
      const login = ctx.session()
      if (!login) throw new Error('Sign in to register a NAME.')
      const session: Session = login
      const { buyer } = session
      if (ctx.slot.open() || ctx.busy()) throw shopBusy()
      const op = { state: 'reviewing' as ShopOperationState }
      ctx.slot.show(op, { step: 'loading', subject: 'name' }, { onClose: () => ctx.slot.hide(op) }, { pointer: req.input === 'pointer' })
      const active = () => ctx.slot.holds(op) && current(session)
      let record: NameRecord | undefined
      let name = req.name
      let id = ctx.id()
      const close = () => ctx.slot.hide(op)
      const say = (message: string) => {
        if (ctx.slot.holds(op)) ctx.slot.show(op, { step: 'failed', message: current(session) ? message : 'Your sign-in changed.', retry: false }, { onClose: close })
      }
      const reviewError = (e: unknown) => {
        if (e instanceof NameTakenError) return 'Someone else got this NAME first. Try another one.'
        if (e instanceof InsufficientManaError || e instanceof NameReviewError) return e.message
        return 'We couldn’t verify the registration terms on Ethereum. Check again later.'
      }
      const provider = ctx.sender(buyer)
      const allowed = async () => {
        await ctx.refresh()
        if (!await eligible(session, provider)) throw new NameReviewError('This wallet can’t register a NAME with Ethereum MANA here.')
      }
      async function display(saved: NameRecord) {
        record = saved
        op.state = nameState(saved)
        if (!active()) return
        if (op.state === 'pending') {
          watch(saved)
          const check = () => {
            void checkStatus(session).then(rows => {
              const latest = rows.find(row => row.id === id)
              if (latest) return display(latest)
            }).catch(() => say('Reopen the Shop to check your pending NAME purchase.'))
          }
          const last = saved.handoffs.at(-1)!
          const msg = last.step === 'approve' ? 'We’re checking your Ethereum approval.' : 'We’re checking your NAME registration on Ethereum.'
          const view = last.hash ? { step: 'pending' as const, message: msg, nameTransaction: { step: last.step, hash: last.hash } }
            : { step: 'pending' as const, message: msg, check: 'ready' as const }
          ctx.slot.show(op, view, { onClose: close, onCheckAgain: check })
        } else if (op.state === 'reviewing') {
          try { await review() } catch {
            if (active()) ctx.slot.show(op, { step: 'nameApproved', name, buyer }, { onClose: close, onEndCheckout: endCheckout })
          }
        } else if (op.state === 'succeeded') {
          const hash = saved.handoffs.at(-1)!.hash!
          ctx.slot.show(op, { step: 'nameMana', name, buyer, result: 'registered', hash }, { onClose: close })
          const balance = await ctx.balance(buyer).catch(() => undefined)
          if (active() && balance !== undefined) ctx.slot.show(op, { step: 'nameMana', name, buyer, result: 'registered', hash, balance }, { onClose: close })
        } else {
          say(op.state === 'failed' ? 'The Ethereum transaction failed. A network fee may have been charged.' : 'Registration cancelled. Any previous MANA approval may still be active.')
        }
      }
      function endCheckout() {
        if (!active() || confirming || !record || nameState(record) !== 'reviewing') return
        void journal.endApproval(buyer, id).then(publish).then(close).catch(() => say('Reopen the NAME to check the approval.'))
      }
      async function review() {
        await allowed()
        const [{ balance }, chain] = await Promise.all([terms(buyer, name), readChainId(provider!)])
        if (!active()) return
        const approved = record && nameState(record) === 'reviewing'
        const handlers = { onClose: close, ...(approved ? { onEndCheckout: endCheckout } : {}) }
        if (chain !== CHAIN.ETHEREUM) {
          const view = approved ? { step: 'nameApproved' as const, name, buyer }
            : { step: 'failed' as const, message: 'Switch to Ethereum Mainnet to continue.', retry: true, switchTo: 'Ethereum Mainnet' }
          ctx.slot.show(op, view, {
            ...handlers, onSwitchNetwork: () => {
              if (active() && ctx.sender(buyer) === provider) void requestChainSwitch(provider!, CHAIN.ETHEREUM).then(review).catch(() => say('Switch to Ethereum Mainnet to continue.'))
            }
          })
          return
        }
        ctx.slot.show(op, { step: 'nameMana', name, buyer, balance }, { ...handlers, onConfirm: () => void confirm() })
      }
      async function report(saved: NameRecord) {
        publish(saved)
        await display(saved)
      }
      let confirming = false
      async function confirm() {
        if (confirming || !active() || !provider) return
        confirming = true
        const attempt = ctx.id()
        let handed: NameRecord | undefined
        try {
          handed = await journal.handoff({ buyer, name, id, attempt, now: ctx.now() }, async () => {
            await allowed()
            const { allowance, balance } = await terms(buyer, name)
            if (balance < NAME_PRICE_WEI) throw new InsufficientManaError(balance, NAME_PRICE_WEI)
            return allowance >= NAME_PRICE_WEI ? 'register' : 'approve'
          }, () => {
            if (!active() || !ctx.enabled() || ctx.sender(buyer) !== provider) throw new NameReviewError('Your checkout changed. Reopen this NAME.')
          })
          publish(handed)
          // Mark pending before awaiting the wallet. The original handler outlives the dialog and follows its own attempt.
          await display(handed)
          let hash: string
          try {
            hash = await sendNameHandoff(handed, provider, () => active() && ctx.enabled() && ctx.sender(buyer) === provider)
          } catch (e) {
            // Only a rejection of the wallet handoff itself proves that it was unsent.
            if (e instanceof RefusedBeforeWallet || isWalletRefusal(e)) {
              const stopped = await journal.update(buyer, id, attempt, { hash: null, outcome: 'rejected' })
              if (stopped) await report(stopped)
            }
            return
          }
          const answer = { buyer, id, attempt, hash }
          bindings.set(attempt, answer)
          const saved = await bind(answer).finally(() => retryBinding(answer))
          if (saved) {
            handed = saved
            publish(saved)
            await display(saved)
            const updated = await reconcile(saved)
            if (updated !== saved) await display(updated)
          }
        } catch (e) {
          if (handed) await display(handed)
          else if (active() && e instanceof InsufficientNameApproval) {
            ctx.slot.show(op, { step: 'nameApproved', name, buyer, message: e.message }, { onClose: close, onEndCheckout: endCheckout })
          } else if (active()) say(e instanceof NameJournalError ? 'This browser couldn’t save the details. This step hasn’t been sent.' : reviewError(e))
        } finally { confirming = false }
      }
      try {
        const rows = await journal.read(session.buyer)
        if (!active()) throw shopBusy()
        record = rows.find(row => ['pending', 'reviewing'].includes(nameState(row))) ??
          rows.find(row => row.label === name.toLowerCase() && nameState(row) === 'succeeded')
        openViews.set(op, { id: record?.id ?? id, display })
        if (record) {
          name = record.name
          id = record.id
          await display(record)
          return nameSnapshot(record)
        }
        await review()
        return { v: 1 as const, buyer, name, mode: 'live' as const, operation: id, items: [] as [], state: op.state }
      } catch (e) {
        if (ctx.slot.holds(op)) close()
        throw e
      }
    },
  }
}
