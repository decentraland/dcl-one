import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopContractLink } from './ShopContractLink'
import { ShopSendOffer, type ShopSendOfferItem, type ShopSendOfferStep } from './ShopSendOffer'

const ITEM: ShopSendOfferItem = { name: 'Dance Bug', image: '/dance-bug.png', rarity: 'epic', creator: { name: 'Aurora' } }

function form(overrides: Partial<Extract<ShopSendOfferStep, { kind: 'form' }>> = {}): Extract<ShopSendOfferStep, { kind: 'form' }> {
  return {
    kind: 'form',
    network: 'polygon',
    price: '',
    onPrice: vi.fn(),
    expiresAt: '2026-12-31',
    minExpiresAt: '2026-12-15',
    onExpiresAt: vi.fn(),
    canSend: false,
    onSend: vi.fn(),
    ...overrides
  }
}

describe('when the offer dialog shows its form', () => {
  it('should title it, show the balance, the item and its creator, and the two fields', () => {
    render(<ShopSendOffer item={ITEM} step={form()} balance="200" onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Make an offer' })
    expect(dialog).toHaveTextContent('MANA balance: 200')
    expect(dialog).toHaveTextContent('Set your offer amount and expiration date for Dance Bug.')
    expect(within(dialog).getByText('Aurora')).toBeInTheDocument()
    // One way out besides Send offer: the title bar's own.
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Close', 'Send offer'])
    expect(screen.getByLabelText('Offer amount')).toHaveAttribute('inputmode', 'decimal')
    expect(screen.getByLabelText('Expiration date')).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText('Expiration date')).toHaveAttribute('min', '2026-12-15')
    expect(screen.getByLabelText('Expiration date')).not.toHaveAttribute('max')
  })

  it('should stop its date picker at the last day the page gives', () => {
    render(<ShopSendOffer item={ITEM} step={form({ maxExpiresAt: '2027-12-14' })} onClose={() => {}} />)
    expect(screen.getByLabelText('Expiration date')).toHaveAttribute('max', '2027-12-14')
  })

  it('should say what the offer is for when the name alone does not', () => {
    render(<ShopSendOffer item={{ name: 'Sunset Estate', detail: 'Estate · 9 parcels', whole: 'all 9 parcels of Sunset Estate' }} step={form()} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).toHaveTextContent('Set your offer amount and expiration date for all 9 parcels of Sunset Estate.')
  })

  it('should leave the balance line out while it is unknown', () => {
    render(<ShopSendOffer item={ITEM} step={form()} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).not.toHaveTextContent('MANA balance')
  })

  it('should report edits and send only when the page allows it', () => {
    const step = form()
    const { rerender } = render(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText('Offer amount'), { target: { value: '12.5' } })
    fireEvent.change(screen.getByLabelText('Expiration date'), { target: { value: '2027-01-15' } })
    expect(step.onPrice).toHaveBeenCalledWith('12.5')
    expect(step.onExpiresAt).toHaveBeenCalledWith('2027-01-15')
    const send = screen.getByRole('button', { name: 'Send offer' })
    expect(send).toBeDisabled()
    fireEvent.submit(screen.getByRole('form', { name: 'Offer on Dance Bug' }))
    expect(step.onSend).not.toHaveBeenCalled()

    const ready = form({ price: '12.5', canSend: true })
    rerender(<ShopSendOffer item={ITEM} step={ready} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send offer' }))
    expect(ready.onSend).toHaveBeenCalledOnce()
  })

  it('should say over the button what the offer may take, whole, and describe Send offer with it', () => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={form()} onClose={() => {}} />)
    const send = () => screen.getByRole('button', { name: 'Send offer' })
    expect(send()).toBeDisabled()
    expect(send()).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(/^Up to/)).toBeNull()
    rerender(<ShopSendOffer item={ITEM} step={form({ price: '1000000.5', amount: '1,000,000.5', canSend: true })} onClose={() => {}} />)
    expect(send()).toHaveAccessibleDescription('Up to 1,000,000.5 MANA will leave your account only if the seller accepts your offer.')
    // It changes with each key typed, so only the button reads it out.
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    rerender(<ShopSendOffer item={ITEM} step={form({ network: 'ethereum', price: '500', amount: '500', canSend: true })} onClose={() => {}} />)
    expect(send()).toHaveAccessibleDescription('Up to 500 MANA on Ethereum will leave your account only if the seller accepts your offer.')
  })

  it('should leave that line out while the amount is not one it can offer', () => {
    render(<ShopSendOffer item={ITEM} step={form({ price: '5000', amount: '5,000', priceError: "You don't have enough MANA." })} onClose={() => {}} />)
    expect(screen.queryByText(/^Up to/)).toBeNull()
  })

  it('should say what sending it also approves, with the contract that takes it, and describe Send offer with it', () => {
    const contract = { name: 'TheMarketplace', href: 'https://example.com/address/0x1' }
    const { rerender } = render(
      <ShopSendOffer item={ITEM} step={form({ amount: '80', canSend: true, approval: { total: '80', contract, chain: 'Polygon' } })} onClose={() => {}} />
    )
    const send = () => screen.getByRole('button', { name: 'Send offer' })
    const takes = 'Up to 80 MANA will leave your account only if the seller accepts your offer.'
    expect(send()).toHaveAccessibleDescription(
      `${takes} Sending it also lets TheMarketplace take up to 80 MANA on Polygon. The approval stays even if this offer isn't sent.`
    )
    expect(screen.getByRole('link', { name: 'TheMarketplace (opens in a new tab)' })).toHaveAttribute('href', contract.href)
    const parts = { offer: '80', others: '100' }
    rerender(
      <ShopSendOffer
        item={ITEM}
        step={form({ amount: '80', canSend: true, approval: { total: '180', parts, contract: { name: 'TheMarketplace' }, chain: 'Polygon' } })}
        onClose={() => {}}
      />
    )
    expect(send()).toHaveAccessibleDescription(
      `${takes} Sending it also lets TheMarketplace take up to 180 MANA on Polygon: 80 for this offer and 100 for your other open offers. It's one approval for all of them, and it stays even if this offer isn't sent.`
    )
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('should warn that the open offers add up to more than the balance, and still let it send', () => {
    const step = form({ amount: '1,000,000', canSend: true, beyondBalance: { total: '1,100,000', balance: '1,050,000', getManaHref: '/wallets' } })
    render(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    const warning = screen.getByText(/Your open offers add up to/).closest('[data-tone]')!
    expect(warning).toHaveAttribute('data-tone', 'warning')
    // Its total changes with every key: no live region reads it, and Send offer does.
    expect(warning).toHaveAttribute('role', 'note')
    expect(warning).toHaveTextContent('Your open offers add up to 1,100,000 MANA and you have 1,050,000. If one is accepted, you may need to add MANA for the others. Get MANA')
    expect(screen.getByRole('link', { name: 'Get MANA (opens in a new tab)' })).toHaveAttribute('href', '/wallets')
    const send = screen.getByRole('button', { name: 'Send offer' })
    expect(send).toHaveAccessibleDescription(/^Up to 1,000,000 MANA will leave .* Your open offers add up to 1,100,000 MANA/)
    fireEvent.click(send)
    expect(step.onSend).toHaveBeenCalledOnce()
  })

  it('should say once that the open offers pass the balance, each time that warning appears', () => {
    const at = (total?: string) => (
      <ShopSendOffer item={ITEM} step={form({ amount: '10', canSend: true, ...(total ? { beyondBalance: { total, balance: '15', getManaHref: '/wallets' } } : {}) })} onClose={() => {}} />
    )
    const { rerender } = render(at())
    // There before it has anything to say: a status that arrives with its words may not be read.
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    const said: string[] = []
    const watch = new MutationObserver(() => said.push(status.textContent ?? ''))
    watch.observe(status, { childList: true, characterData: true, subtree: true })
    const after = (total?: string) => {
      rerender(at(total))
      if (watch.takeRecords().length) said.push(status.textContent ?? '')
    }
    const words = 'With this offer, your open offers add up to more than your MANA.'
    after('16')
    expect(said).toEqual([words])
    after('17')
    after('170')
    expect(said).toEqual([words])
    after()
    after('16')
    expect(said).toEqual([words, '', words])
    watch.disconnect()
    // The warning itself, with its figures, isn't a live region.
    const warning = screen.getByText(/Your open offers add up to/)
    expect(warning).toHaveTextContent('Your open offers add up to 16 MANA')
    expect(status).not.toContainElement(warning)
  })

  it('should not say it again when the warning only left while the new amount was checked', () => {
    const at = (total: string | null, funds: 'checking' | 'read') => (
      <ShopSendOffer
        item={ITEM}
        step={form({
          network: 'ethereum',
          amount: '10',
          ethereum: funds === 'read' ? { kind: 'covered' } : { kind: 'pays', funds, onBuyMana: vi.fn(), onBuyEth: vi.fn(), onItsWay: vi.fn(), onRetry: vi.fn() },
          ...(total ? { beyondBalance: { total, balance: '15', getManaHref: '/wallets' } } : {})
        })}
        onClose={() => {}}
      />
    )
    const { rerender } = render(at(null, 'checking'))
    // By its words: the check of the balance has a status of its own.
    const said = () => screen.queryByText('With this offer, your open offers add up to more than your MANA.')
    expect(said()).toBeNull()
    rerender(at('16', 'read'))
    const first = said()
    expect(first).toHaveAttribute('role', 'status')
    rerender(at(null, 'checking'))
    expect(screen.queryByText(/Your open offers add up to/)).toBeNull()
    expect(said()).toBe(first)
    rerender(at('17', 'read'))
    expect(said()).toBe(first)
    // The amount is settled and the balance covers them all.
    rerender(at(null, 'read'))
    expect(said()).toBeNull()
  })

  it('should close from the title bar without sending', () => {
    const step = form({ price: '12.5', canSend: true })
    const onClose = vi.fn()
    render(<ShopSendOffer item={ITEM} step={step} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(step.onSend).not.toHaveBeenCalled()
  })

  it('should say in dollars what the item costs and what the typed MANA is worth', () => {
    const { rerender } = render(<ShopSendOffer item={{ ...ITEM, price: '80 MANA', priceInUsd: '≈ $3.79' }} step={form({ price: '100', priceInUsd: '≈ $4.73' })} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).toHaveTextContent('80 MANA ≈ $3.79')
    expect(screen.getByLabelText('Offer amount')).toHaveAccessibleDescription('≈ $4.73')
    rerender(<ShopSendOffer item={{ ...ITEM, price: '50 Credits' }} step={form({ price: '100' })} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).not.toHaveTextContent('$')
  })

  it('should show a price error on its field', () => {
    render(<ShopSendOffer item={ITEM} step={form({ price: '5000', priceError: "You don't have enough MANA." })} onClose={() => {}} />)
    expect(screen.getByLabelText('Offer amount')).toHaveAccessibleDescription(expect.stringContaining("You don't have enough MANA."))
  })

})

describe('when the offer is being sent', () => {
  it('should put its steps in the place of the fields, take the focus and offer no way to close', () => {
    const contract = { name: 'TheMarketplace', href: 'https://example.com/address/0x1' }
    const step = form({ canSend: true, sending: {
      lead: 'Sign the offer in your wallet.',
      steps: [
        { id: 'approving', label: 'MANA authorized', detail: <ShopContractLink {...contract} />, state: 'done' },
        { id: 'signing', label: 'Sign the offer', state: 'current' },
        { id: 'publishing', label: 'Publish the offer', state: 'waiting' }
      ]
    } })
    const { rerender } = render(<ShopSendOffer item={ITEM} step={form({ canSend: true })} onClose={() => {}} />)
    rerender(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Sending your offer' })).toHaveTextContent('Keep this open until your offer is sent.')
    expect(screen.getByRole('status')).toHaveTextContent('Sign the offer in your wallet.')
    expect(screen.getByRole('group', { name: 'Sending your offer' })).toHaveFocus()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Sending…'])
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByLabelText('Offer amount')).not.toBeVisible()
    fireEvent.submit(screen.getByLabelText('Offer amount').closest('form')!)
    expect(step.onSend).not.toHaveBeenCalled()
    const steps = screen.getAllByRole('listitem')
    expect(steps.map((row) => row.getAttribute('data-state'))).toEqual(['done', 'current', 'waiting'])
    expect(steps.map((row) => row.getAttribute('aria-current'))).toEqual([null, 'step', null])
    expect(screen.getByRole('img', { name: 'Done' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'TheMarketplace (opens in a new tab)' })).toHaveAttribute('href', contract.href)
  })

  it.each<[string, ShopSendOfferStep, () => HTMLElement]>([
    ['the form when it was not sent', form({ canSend: true, status: <p role="alert">Try again.</p> }), () => screen.getByRole('form', { name: 'Offer on Dance Bug' })],
    ['the outcome when it was sent', { kind: 'sent', myOffers: { href: '/offers' }, onContinue: () => {} }, () => screen.getByRole('status')]
  ])('should hand the focus to %s', (_, after, target) => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={form({ sending: { lead: 'Checking your offer…' } })} onClose={() => {}} />)
    rerender(<ShopSendOffer item={ITEM} step={after} onClose={() => {}} />)
    expect(target()).toHaveFocus()
  })

  it('should leave the focus alone when the dialog opens on its form', () => {
    render(<ShopSendOffer item={ITEM} step={form()} onClose={() => {}} />)
    expect(screen.getByRole('form', { name: 'Offer on Dance Bug' })).not.toHaveFocus()
  })

  it('should say only what happens now when there are no steps to list', () => {
    render(<ShopSendOffer item={ITEM} step={form({ sending: { lead: 'Checking your offer…' } })} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent('Checking your offer…')
    expect(screen.queryByRole('list')).toBeNull()
  })
})

describe("when the offer's MANA is authorized in a step of its own", () => {
  type Complete = Extract<ShopSendOfferStep, { kind: 'complete' }>
  const base = () => ({ kind: 'complete' as const, network: 'polygon' as const, settingsHref: '/shop/settings', onNext: vi.fn() })
  const approval = { total: '80', contract: { name: 'Decentraland Marketplace', href: 'https://example.com/address/0x1' }, chain: 'Polygon' }
  const authorize = (over: Partial<Extract<Complete, { at: 'authorize' }>> = {}): Complete => ({ ...base(), at: 'authorize', approval, ...over })
  const sign = (over: Partial<Extract<Complete, { at: 'sign' }>> = {}): Complete => ({ ...base(), at: 'sign', amount: '80', ...over })
  const steps = () => screen.getByRole('list', { name: "Your offer's steps" })
  const current = () => within(steps()).getAllByRole('listitem').find((row) => row.getAttribute('aria-current') === 'step')

  it('should say what Authorize lets the contract take, and go on with its own press', () => {
    const step = authorize()
    render(<ShopSendOffer item={ITEM} step={step} balance="200" onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Complete your offer' })
    expect(dialog).toHaveTextContent('MANA balance: 200')
    expect(current()).toHaveTextContent('1Authorize')
    expect(dialog).toHaveTextContent('First, authorize the Decentraland Marketplace on Polygon to use your MANA when a seller accepts your offer. Nothing is charged now.')
    expect(screen.getByRole('link', { name: 'Decentraland Marketplace (opens in a new tab)' })).toHaveAttribute('href', approval.contract.href)
    expect(screen.getByRole('status')).toHaveTextContent('Only what this offer needsUp to 80 MANA. You can change it anytime in Settings.')
    expect(screen.getByRole('link', { name: 'Settings (opens in a new tab)' })).toHaveAttribute('href', '/shop/settings')
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))
    expect(step.onNext).toHaveBeenCalledOnce()
  })

  it('should tell the other open offers it covers, and the network fee where there is one', () => {
    render(<ShopSendOffer item={ITEM} step={authorize({ network: 'ethereum', networkFee: true, approval: { ...approval, total: '180', parts: { offer: '80', others: '100' }, chain: 'Ethereum' } })} onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Complete your offer' })
    expect(dialog).toHaveTextContent('No MANA is charged now: you only pay the network fee.')
    expect(dialog).not.toHaveTextContent('Nothing is charged now')
    expect(screen.getByRole('status')).toHaveTextContent('Only what your offers needUp to 180 MANA: 80 for this offer and 100 for your other open offers. You can change it')
    expect([...screen.getByRole('status').querySelectorAll('[data-network]')].map((mark) => mark.getAttribute('data-network'))).toEqual(['ethereum', 'ethereum', 'ethereum'])
  })

  it('should hold the dialog and its button while the step is under way, and take the focus', () => {
    const onClose = vi.fn()
    const { rerender } = render(<ShopSendOffer item={ITEM} step={authorize()} onClose={onClose} />)
    const escape = () => fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
    escape()
    expect(onClose).toHaveBeenCalledOnce()
    const step = authorize({ busy: 'Authorize 80 MANA in your wallet.' })
    rerender(<ShopSendOffer item={ITEM} step={step} onClose={onClose} />)
    escape()
    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toHaveTextContent(/^Authorize 80 MANA in your wallet\.$/)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Authorize' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))
    expect(step.onNext).not.toHaveBeenCalled()
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toHaveFocus()
  })

  it('should let the dialog close while the step only reads, with its button held', () => {
    const onClose = vi.fn()
    const step = authorize({ busy: 'Checking your MANA authorization…', reading: true })
    render(<ShopSendOffer item={ITEM} step={step} onClose={onClose} />)
    expect(screen.getByRole('status')).toHaveTextContent(/^Checking your MANA authorization…$/)
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }))
    expect(step.onNext).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('should go on to Sign in the same dialog, with the focus, and say that the authorization stays', () => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={authorize()} onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Complete your offer' })
    const step = sign()
    rerender(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Complete your offer' })).toBe(dialog)
    expect(current()).toHaveTextContent('2Sign')
    expect(screen.getByRole('group', { name: 'Sign your offer' })).toHaveFocus()
    expect(dialog).toHaveTextContent('MANA authorized. Sign to place your offer of 80 MANA for Dance Bug.')
    expect(screen.getByRole('group', { name: 'Sign your offer' }).querySelector('[data-network]')).toHaveAttribute('data-network', 'polygon')
    expect(screen.getByRole('status')).toHaveTextContent("It stays authorized even if you don't sign this offer. You can change it anytime in Settings.")
    fireEvent.click(screen.getByRole('button', { name: 'Sign offer' }))
    expect(step.onNext).toHaveBeenCalledOnce()
  })

  it("should mark the offer's MANA with Ethereum's icon on Ethereum", () => {
    render(<ShopSendOffer item={ITEM} step={sign({ network: 'ethereum' })} onClose={() => {}} />)
    expect(screen.getByRole('group', { name: 'Sign your offer' }).querySelector('[data-network]')).toHaveAttribute('data-network', 'ethereum')
  })

  it('should show what went wrong in the step, and hand the focus to the form when it comes back', () => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={sign({ status: <p role="alert">You declined.</p> })} onClose={() => {}} />)
    expect(screen.getByRole('alert')).toHaveTextContent('You declined.')
    rerender(<ShopSendOffer item={ITEM} step={form({ canSend: true })} onClose={() => {}} />)
    expect(screen.getByRole('form', { name: 'Offer on Dance Bug' })).toHaveFocus()
  })
})

describe('when the buyer cannot offer', () => {
  it('should show the message in place of the fields, with no Send offer', () => {
    render(<ShopSendOffer item={ITEM} step={{ kind: 'message', message: <p role="alert">You own Dance Bug.</p> }} onClose={() => {}} />)
    expect(screen.getByRole('alert')).toHaveTextContent('You own Dance Bug.')
    expect(screen.queryByLabelText('Price')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send offer' })).toBeNull()
  })

  it('should ask for no amount or date beside a message', () => {
    render(<ShopSendOffer item={ITEM} step={{ kind: 'message', message: <p>You own Dance Bug.</p> }} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).not.toHaveTextContent('Set your offer amount')
  })

  it('should draw what the message needs as its one button', () => {
    const onClick = vi.fn()
    render(<ShopSendOffer item={ITEM} step={{ kind: 'message', message: <p>Offers need a wallet.</p>, action: { label: 'Connect a wallet', onClick } }} onClose={() => {}} />)
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Close', 'Connect a wallet'])
    fireEvent.click(screen.getByRole('button', { name: 'Connect a wallet' }))
    expect(onClick).toHaveBeenCalledOnce()
  })
})

describe('when the offer is sent', () => {
  it('should say so and lead to the offers or back to shopping', () => {
    const onContinue = vi.fn()
    render(<ShopSendOffer item={ITEM} step={{ kind: 'sent', myOffers: { href: '/shop/my-items?section=bids' }, onContinue }} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Offer sent!' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('You can track your offer in My offers.')
    expect(screen.getByRole('link', { name: 'My offers' })).toHaveAttribute('href', '/shop/my-items?section=bids')
    fireEvent.click(screen.getByRole('button', { name: 'Continue shopping' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it.each([
    { where: 'side by side', phone: false, order: ['My offers', 'Continue shopping'] },
    { where: 'on a phone, the main one first', phone: true, order: ['Continue shopping', 'My offers'] }
  ])('should order its two actions $where', ({ phone, order }) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: phone && query === '(max-width: 767px)',
      addEventListener: () => {},
      removeEventListener: () => {}
    }))
    try {
      render(<ShopSendOffer item={ITEM} step={{ kind: 'sent', myOffers: { href: '/offers' }, onContinue: vi.fn() }} onClose={() => {}} />)
      const actions = [screen.getByRole('link', { name: 'My offers' }), screen.getByRole('button', { name: 'Continue shopping' })]
      actions.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      expect(actions.map((action) => action.textContent?.trim())).toEqual(order)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
