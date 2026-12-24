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
    expect(dialog).toHaveTextContent('My MANA Balance: 200')
    expect(dialog).toHaveTextContent('Set a price and expiration date for your bid on Dance Bug.')
    expect(within(dialog).getByText('Aurora')).toBeInTheDocument()
    expect(screen.getByLabelText('Price')).toHaveAttribute('inputmode', 'decimal')
    expect(screen.getByLabelText('Expiration Date')).toHaveAttribute('type', 'date')
    expect(screen.getByLabelText('Expiration Date')).toHaveAttribute('min', '2026-12-15')
  })

  it('should leave the balance line out while it is unknown', () => {
    render(<ShopSendOffer item={ITEM} step={form()} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).not.toHaveTextContent('My MANA Balance')
  })

  it('should report edits and send only when the page allows it', () => {
    const step = form()
    const { rerender } = render(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText('Price'), { target: { value: '12.5' } })
    fireEvent.change(screen.getByLabelText('Expiration Date'), { target: { value: '2027-01-15' } })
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

  it('should say on the button how much it offers, once there is an amount', () => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={form()} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Send offer' })).toBeDisabled()
    const ready = form({ price: '2500', amount: '2,500', canSend: true })
    rerender(<ShopSendOffer item={ITEM} step={ready} onClose={() => {}} />)
    const send = screen.getByRole('button', { name: 'Offer 2,500 MANA' })
    expect(send.querySelector('[data-network="polygon"] svg')).toHaveAttribute('aria-hidden', 'true')
    fireEvent.click(send)
    expect(ready.onSend).toHaveBeenCalledOnce()
  })

  it('should say an amount too long for the button whole, right over it', () => {
    const { rerender } = render(<ShopSendOffer item={ITEM} step={form({ price: '99999.5', amount: '99,999.5', canSend: true })} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Offer 99,999.5 MANA' })).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText(/You're offering/)).toBeNull()
    rerender(<ShopSendOffer item={ITEM} step={form({ price: '1000000', amount: '1,000,000', canSend: true })} onClose={() => {}} />)
    const send = screen.getByRole('button', { name: 'Send offer' })
    expect(send).toHaveAccessibleDescription("You're offering 1,000,000 MANA")
    expect(screen.getByText(/You're offering/).querySelector('[data-network="polygon"]')).toHaveAttribute('aria-hidden', 'true')
  })

  it('should say what sending it also approves, with the contract that takes it, and describe Send offer with it', () => {
    const contract = { name: 'TheMarketplace', href: 'https://example.com/address/0x1' }
    const { rerender } = render(
      <ShopSendOffer item={ITEM} step={form({ amount: '80', canSend: true, approval: { total: '80', contract, chain: 'Polygon' } })} onClose={() => {}} />
    )
    const send = () => screen.getByRole('button', { name: 'Offer 80 MANA' })
    expect(send()).toHaveAccessibleDescription(
      "Sending it also lets TheMarketplace take up to 80 MANA on Polygon. The approval stays even if this offer isn't sent."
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
      "Sending it also lets TheMarketplace take up to 180 MANA on Polygon: 80 for this offer and 100 for your other open offers. It's one approval for all of them, and it stays even if this offer isn't sent."
    )
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('should warn that the open offers add up to more than the balance, and still let it send', () => {
    const step = form({ amount: '1,000,000', canSend: true, beyondBalance: { total: '1,100,000', balance: '1,050,000', getManaHref: '/wallets' } })
    render(<ShopSendOffer item={ITEM} step={step} onClose={() => {}} />)
    const warning = screen.getByText(/Your open offers add up to/).closest('[data-tone]')!
    expect(warning).toHaveAttribute('data-tone', 'warning')
    expect(warning).toHaveTextContent('Your open offers add up to 1,100,000 MANA and you have 1,050,000. If one is accepted, you may need to add MANA for the others. Get MANA')
    expect(screen.getByRole('link', { name: 'Get MANA (opens in a new tab)' })).toHaveAttribute('href', '/wallets')
    const send = screen.getByRole('button', { name: 'Send offer' })
    expect(send).toHaveAccessibleDescription(/^You're offering 1,000,000 MANA Your open offers add up to 1,100,000 MANA/)
    fireEvent.click(send)
    expect(step.onSend).toHaveBeenCalledOnce()
  })

  it('should offer Cancel beside Send offer, which closes without sending', () => {
    const step = form({ price: '12.5', canSend: true })
    const onClose = vi.fn()
    render(<ShopSendOffer item={ITEM} step={step} onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(step.onSend).not.toHaveBeenCalled()
  })

  it('should say in dollars what the item costs and what the typed MANA is worth', () => {
    const { rerender } = render(<ShopSendOffer item={{ ...ITEM, price: '80 MANA', priceInUsd: '≈ $3.79' }} step={form({ price: '100', priceInUsd: '≈ $4.73' })} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).toHaveTextContent('80 MANA ≈ $3.79')
    expect(screen.getByLabelText('Price')).toHaveAccessibleDescription('≈ $4.73')
    rerender(<ShopSendOffer item={{ ...ITEM, price: '50 Credits' }} step={form({ price: '100' })} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Make an offer' })).not.toHaveTextContent('$')
  })

  it('should show a price error on its field', () => {
    render(<ShopSendOffer item={ITEM} step={form({ price: '5000', priceError: "You don't have enough MANA." })} onClose={() => {}} />)
    expect(screen.getByLabelText('Price')).toHaveAccessibleDescription(expect.stringContaining("You don't have enough MANA."))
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
    expect(screen.getByLabelText('Price')).not.toBeVisible()
    fireEvent.submit(screen.getByLabelText('Price').closest('form')!)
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

describe('when the buyer cannot offer', () => {
  it('should show the message in place of the fields, with no Send offer', () => {
    render(<ShopSendOffer item={ITEM} step={{ kind: 'message', message: <p role="alert">You own Dance Bug.</p> }} onClose={() => {}} />)
    expect(screen.getByRole('alert')).toHaveTextContent('You own Dance Bug.')
    expect(screen.queryByLabelText('Price')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send offer' })).toBeNull()
  })
})

describe('when the offer is sent', () => {
  it('should say so and lead to the offers or back to shopping', () => {
    const onContinue = vi.fn()
    render(<ShopSendOffer item={ITEM} step={{ kind: 'sent', myOffers: { href: '/shop/my-items?section=bids' }, onContinue }} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Offer sent!' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Your offer has been sent successfully!')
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
