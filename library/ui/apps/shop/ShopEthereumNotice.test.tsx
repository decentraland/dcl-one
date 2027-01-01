import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopEthereumNotice, type ShopEthereumNoticeReason } from './ShopEthereumNotice'

describe('ShopEthereumNotice', () => {
  it.each([
    ['history', 'Allow site data for this page'],
    ['listing-unread', 'It may have been sold or cancelled.'],
    ['estate-unread', "We couldn't read this Estate's parcels"],
    ['estate-changed', "isn't the one this page shows"],
    ['not-in-mana', "isn't priced in MANA"],
    ['unsupported', "can't be bought with an email account"],
    ['off', "isn't available right now"],
    ['offer-unread', "This offer couldn't be read. Try again in a moment."],
    ['offer-changed', "We couldn't confirm that this is the offer you signed. Refresh to check it again."],
    ['offer-closed', "This offer isn't open any more, so there's nothing left to cancel."]
  ] satisfies [ShopEthereumNoticeReason, string][])('should say why when the reason is %s', (reason, text) => {
    const onClose = vi.fn()
    render(<ShopEthereumNotice reason={reason} onClose={onClose} />)
    expect(screen.getByRole('status')).toHaveTextContent(text)
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('should name the other purchase it waits for, and look for it again', () => {
    const onRetry = vi.fn()
    render(<ShopEthereumNotice reason="waits" onRetry={onRetry} txUrl="https://etherscan.io/tx/0xa" onClose={() => undefined} />)
    expect(screen.getByRole('dialog', { name: 'Another purchase is on its way' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('You can buy this one once it ends.')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0xa')
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('should show its Check again busy while that read is under way', () => {
    const onRetry = vi.fn()
    const { rerender } = render(<ShopEthereumNotice reason="waits" onRetry={onRetry} txUrl="https://etherscan.io/tx/0xa" onClose={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Check again' })).not.toHaveAttribute('aria-busy', 'true')
    rerender(<ShopEthereumNotice reason="waits" onRetry={onRetry} busy txUrl="https://etherscan.io/tx/0xa" onClose={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Check again' })).toHaveAttribute('aria-busy', 'true')
    // The notice and its link stay while it reads.
    expect(screen.getByRole('status')).toHaveTextContent('You can buy this one once it ends.')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0xa')
  })

  describe('for a transfer', () => {
    it('should say that an earlier transfer of the token may still go through, and look for it again', () => {
      const onRetry = vi.fn()
      render(<ShopEthereumNotice reason="earlier-transfer" forTransfer="pepin.dcl.eth" onRetry={onRetry} txUrl="https://etherscan.io/tx/0xa" onClose={() => undefined} />)
      expect(screen.getByRole('dialog', { name: 'An earlier transfer of pepin.dcl.eth may still go through' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(
        "You can't send it to someone else until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it. Nothing was sent for this one."
      )
      expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0xa')
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      expect(onRetry).toHaveBeenCalledOnce()
    })

    it('should say that another transaction is on its way, with no link when it has no hash', () => {
      render(<ShopEthereumNotice reason="waits" forTransfer="pepin.dcl.eth" onRetry={() => undefined} txUrl={null} onClose={() => undefined} />)
      expect(screen.getByRole('dialog', { name: 'Another transaction is on its way' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('You can send this one once it ends. Nothing was sent for this one.')
      expect(screen.getByRole('status')).not.toHaveTextContent(/earlier transfer|buy/)
      expect(screen.queryByRole('link')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
    })

    it('should say what it sends, not a purchase, when this browser keeps nothing', () => {
      render(<ShopEthereumNotice reason="history" forTransfer="pepin.dcl.eth" onClose={() => undefined} />)
      expect(screen.getByRole('dialog', { name: "Can't send this here" })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent("This browser can't keep track of what you send")
    })
  })

  it.each(['offer-changed', 'offer-closed'] as const)('should offer to refresh the page for an %s notice, not to try again', (reason) => {
    const onRetry = vi.fn()
    render(<ShopEthereumNotice reason={reason} onRetry={onRetry} onClose={() => undefined} />)
    expect(screen.getByRole('dialog', { name: 'Cancel your offer' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it.each([
    ['waits', 'Another transaction is on its way', 'You can rent this once it ends. Nothing was sent for this one.'],
    ['history', "Can't send this here", "This browser can't keep track of what you send"],
    ['listing-unread', "Can't rent this here", "This listing couldn't be read. It may have been rented or cancelled. Nothing was sent."],
    ['estate-unread', "Can't rent this here", "We couldn't read this Estate's parcels to confirm what you are renting. Nothing was sent."],
    [
      'estate-changed',
      "Can't rent this here",
      "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was sent."
    ],
    ['not-in-mana', "Can't rent this here", "This listing isn't priced in MANA, so it can't be rented here."],
    ['unsupported', "Can't rent this here", "This listing can't be rented with an email account."],
    ['off', "Can't rent this here", "Paying on Ethereum with an email account isn't available right now. Nothing was sent."]
  ] as const)('should say for a rent why it can\'t start (%s)', (reason, title, text) => {
    render(<ShopEthereumNotice reason={reason} forRent onRetry={() => undefined} onClose={() => undefined} />)
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(text)
    expect(screen.getByRole('status')).not.toHaveTextContent(/buy|purchase/i)
  })

  it('should offer to try again when it can be read again', () => {
    const onRetry = vi.fn()
    render(<ShopEthereumNotice reason="listing-unread" onRetry={onRetry} onClose={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })
})
