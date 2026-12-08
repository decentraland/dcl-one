import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopBuyManaDialog, type ShopBuyManaStep } from './ShopBuyManaDialog'

const choose = (over: Partial<Extract<ShopBuyManaStep, { kind: 'choose' }>> = {}): ShopBuyManaStep => ({
  kind: 'choose',
  network: 'polygon',
  onNetwork: vi.fn(),
  onContinue: vi.fn(),
  ...over
})

/** A press and a release on the dialog's backdrop, outside its box (jsdom lays the box out at 0 × 0). */
function pressBackdrop() {
  const dialog = screen.getByRole('dialog')
  fireEvent.pointerDown(dialog, { clientX: -10, clientY: -10 })
  fireEvent.click(dialog, { clientX: -10, clientY: -10 })
}

describe('ShopBuyManaDialog', () => {
  describe('when choosing the network', () => {
    it('should pick a network and continue, with no amount to enter', () => {
      const step = choose()
      render(<ShopBuyManaDialog step={step} onClose={() => undefined} />)
      expect(screen.getByRole('radio', { name: /Polygon MANA/ })).toBeChecked()
      fireEvent.click(screen.getByRole('radio', { name: /Ethereum MANA/ }))
      expect(step.kind === 'choose' && step.onNetwork).toHaveBeenCalledWith('ethereum')
      expect(screen.queryByRole('textbox')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(step.kind === 'choose' && step.onContinue).toHaveBeenCalledTimes(1)
    })

    it('should say why the widget did not open, and wait while it is being prepared', () => {
      const step = choose({ error: 'Card purchases are not available right now.', busy: true })
      render(<ShopBuyManaDialog step={step} onClose={() => undefined} />)
      expect(screen.getByRole('alert')).toHaveTextContent('Card purchases are not available right now.')
      fireEvent.submit(screen.getByRole('button', { name: /Continue/ }).closest('form') as HTMLFormElement)
      expect(step.kind === 'choose' && step.onContinue).not.toHaveBeenCalled()
    })

    it('should close on a press on the backdrop', () => {
      const onClose = vi.fn()
      render(<ShopBuyManaDialog step={choose()} onClose={onClose} />)
      pressBackdrop()
      expect(onClose).toHaveBeenCalled()
    })
  })

  describe('when the widget is open', () => {
    it("should show Transak's checkout in a frame that may use the camera and payments", () => {
      render(<ShopBuyManaDialog step={{ kind: 'widget', url: 'https://global.transak.com/?sessionId=s-1' }} onClose={() => undefined} />)
      const frame = screen.getByTitle('Transak checkout')
      expect(frame).toHaveAttribute('src', 'https://global.transak.com/?sessionId=s-1')
      expect(frame).toHaveAttribute('allow', 'camera;microphone;payment')
    })

    it('should wait for Transak with no frame while its page is being prepared', () => {
      render(<ShopBuyManaDialog step={{ kind: 'widget', url: null }} onClose={() => undefined} />)
      expect(screen.getByRole('progressbar', { name: 'Waiting for Transak' })).toBeInTheDocument()
      expect(screen.queryByTitle('Transak checkout')).toBeNull()
    })

    it('should stay open on a press on the backdrop, so a click beside the checkout does not drop the purchase', () => {
      const onClose = vi.fn()
      render(<ShopBuyManaDialog step={{ kind: 'widget', url: 'https://global.transak.com/?sessionId=s-1' }} onClose={onClose} />)
      pressBackdrop()
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  describe('when the order has an outcome', () => {
    it('should say the MANA is on its way, then that it arrived with its transaction', () => {
      const onClose = vi.fn()
      const view = render(<ShopBuyManaDialog step={{ kind: 'status', outcome: 'pending', network: 'polygon', manaAmount: 512.5 }} onClose={onClose} />)
      expect(screen.getByRole('heading', { name: 'Your MANA is on its way' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Transak is sending 512.5 MANA to your wallet on Polygon.')
      view.rerender(
        <ShopBuyManaDialog step={{ kind: 'status', outcome: 'completed', network: 'ethereum', manaAmount: 1000, txHref: 'https://etherscan.io/tx/0x1' }} onClose={onClose} />
      )
      expect(screen.getByRole('heading', { name: 'Your MANA arrived' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('1,000 MANA is in your wallet on Ethereum.')
      expect(screen.getByRole('link', { name: 'View transaction' })).toHaveAttribute('href', 'https://etherscan.io/tx/0x1')
      fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Done' }))
      expect(onClose).toHaveBeenCalled()
    })

    it('should offer to try again after an order that ended without MANA', () => {
      const onRetry = vi.fn()
      render(<ShopBuyManaDialog step={{ kind: 'status', outcome: 'failed', network: 'polygon', reason: 'Card declined', onRetry }} onClose={() => undefined} />)
      expect(screen.getByRole('heading', { name: "The payment didn't go through" })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('No MANA was sent.')
      expect(screen.getByRole('status')).toHaveTextContent('Card declined')
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(onRetry).toHaveBeenCalled()
    })

    it('should say the MANA still arrives once it stopped checking, with no way to buy again', () => {
      const onClose = vi.fn()
      render(<ShopBuyManaDialog step={{ kind: 'status', outcome: 'untracked', network: 'ethereum', manaAmount: 80 }} onClose={onClose} />)
      expect(screen.getByRole('heading', { name: 'We stopped checking this order' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('If Transak took your payment, 80 MANA still arrives in your wallet on Ethereum, and your balance will show it.')
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Close' }))
      expect(onClose).toHaveBeenCalled()
    })
  })
})
