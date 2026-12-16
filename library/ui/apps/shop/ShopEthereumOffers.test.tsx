import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopApproveOffers, ShopOffersUnauthorized } from './ShopApproveOffers'
import { ShopCancelOffer } from './ShopCancelOffer'
import { ShopEthereumNotice } from './ShopEthereumNotice'
import { ShopEthereumReview } from './ShopEthereumReview'
import { ShopEthereumSend } from './ShopEthereumSend'
import type { ShopEthereumFunds } from './shopEthereumFunds'

const MANA = 10n ** 18n
const noop = () => undefined
/** An account with no MANA, which neither an authorization nor a cancel takes. */
const withEth = (balance: bigint): ShopEthereumFunds => ({ mana: { needed: 180n * MANA, balance: 0n }, eth: { likelyFee: 10n ** 15n, maxFee: 2n * 10n ** 15n, balance } })
const ETH = 10n ** 18n

describe.each([
  {
    what: 'ShopCancelOffer',
    confirm: 'Cancel the offer',
    back: 'Keep it',
    show: (props: { funds: ShopEthereumFunds | 'checking'; onConfirm(): void; onClose(): void }) => (
      <ShopCancelOffer item={{ name: 'Parcel 1,2', kind: 'LAND' }} offered="120 MANA" expires="December 23" onRetry={noop} {...props} />
    )
  },
  {
    what: 'ShopApproveOffers',
    confirm: 'Authorize',
    back: 'Not now',
    show: (props: { funds: ShopEthereumFunds | 'checking'; onConfirm(): void; onClose(): void }) => (
      <ShopApproveOffers total="180" contract={{ name: 'the Marketplace', href: 'https://example.com/' }} onRetry={noop} {...props} />
    )
  }
])('$what', ({ confirm, back, show }) => {
  it('should ask for the ETH of its fee alone, and go on only with it', () => {
    const onConfirm = vi.fn()
    const { rerender } = render(show({ funds: withEth(ETH), onConfirm, onClose: noop }))
    expect(screen.queryByText('MANA on Ethereum')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: confirm }))
    expect(onConfirm).toHaveBeenCalledOnce()
    for (const funds of [withEth(0n), 'checking'] as const) {
      rerender(show({ funds, onConfirm, onClose: noop }))
      expect(screen.getByRole('button', { name: confirm })).toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(screen.getByRole('button', { name: confirm }))
    }
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should leave everything as it is otherwise', () => {
    const onClose = vi.fn()
    const onConfirm = vi.fn()
    render(show({ funds: withEth(ETH), onConfirm, onClose }))
    fireEvent.click(screen.getByRole('button', { name: back }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('ShopCancelOffer', () => {
  it('should say what the free way out is', () => {
    render(<ShopCancelOffer item={{ name: 'Parcel 1,2', kind: 'LAND' }} offered="120 MANA" expires="December 23" funds={withEth(ETH)} onRetry={noop} onConfirm={noop} onClose={noop} />)
    expect(screen.getByTestId('cancel-offer')).toHaveTextContent('the offer ends by itself on December 23, at no cost')
  })
})

describe('ShopApproveOffers', () => {
  it('should name the most the contract may take, and link to it', () => {
    render(<ShopApproveOffers total="180" contract={{ name: 'the Marketplace', href: 'https://example.com/' }} funds={withEth(ETH)} onRetry={noop} onConfirm={noop} onClose={noop} />)
    expect(screen.getByTestId('approve-offers')).toHaveTextContent('take up to 180 MANA')
    expect(screen.getByRole('link', { name: 'the Marketplace (opens in a new tab)' })).toHaveAttribute('href', 'https://example.com/')
  })
})

describe('ShopEthereumReview over open offers', () => {
  const review = (openOffers?: bigint) => (
    <ShopEthereumReview item={{ name: 'Parcel 1,2', kind: 'LAND' }} spender="the Marketplace" price={120n * MANA} fee={{ likely: 1n, max: 2n }} steps={['buy']} openOffers={openOffers} onConfirm={noop} onClose={noop} />
  )

  it('should say that the purchase uses their authorization, and where to give it again', () => {
    const { rerender } = render(review(180n * MANA))
    expect(screen.getByText(/open offers \(180 MANA\)/)).toHaveTextContent('in My items, under Bids')
    rerender(review())
    expect(screen.queryByText(/open offers/)).not.toBeInTheDocument()
  })
})

describe('ShopEthereumNotice for offers', () => {
  it.each(['waits', 'history'] as const)('should not speak of buying when an offer is stopped by %s', (reason) => {
    const { rerender } = render(<ShopEthereumNotice reason={reason} onClose={noop} />)
    expect(screen.getByRole('dialog')).toHaveTextContent(/buy|your purchases/)
    rerender(<ShopEthereumNotice forOffers reason={reason} onClose={noop} />)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/buy|your purchases/)
  })
})

describe('ShopOffersUnauthorized', () => {
  it('should offer to authorize them, or to see where that stands once sent', () => {
    const onOpen = vi.fn()
    const { rerender } = render(<ShopOffersUnauthorized total="180" onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Authorize again' }))
    rerender(<ShopOffersUnauthorized total="180" sent onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'View status' }))
    expect(onOpen).toHaveBeenCalledTimes(2)
  })
})

describe('ShopEthereumSend, by what is sent', () => {
  it.each([
    ['offer', 'approve', 'Authorizing your MANA', "Your offer wasn't sent", "Your offer wasn't sent and your MANA wasn't spent."],
    ['approval', 'approve', 'Authorizing your MANA', "Your MANA wasn't authorized", "Your offers are as they were and your MANA wasn't spent."],
    ['cancel', 'cancel', 'Cancelling your offer', "Your offer wasn't cancelled", 'so your offer is still open.']
  ] as const)('should name it in the title for %s and say what its failure leaves', (purpose, step, sending, failed, left) => {
    const { rerender } = render(<ShopEthereumSend purpose={purpose} state={{ kind: 'sending', steps: [{ step, state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('dialog', { name: sending })).not.toHaveTextContent(/purchase/i)
    rerender(<ShopEthereumSend purpose={purpose} state={{ kind: 'failed', reason: 'reverted', steps: [{ step, state: 'failed', fee: 1n }] }} onClose={noop} />)
    const dialog = screen.getByRole('dialog', { name: failed })
    expect(dialog).toHaveTextContent(left)
    expect(dialog).not.toHaveTextContent(/purchase/i)
  })
})
