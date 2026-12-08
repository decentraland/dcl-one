import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ShopBuyManaDialog, buyManaAmount, type ShopBuyManaStep } from './ShopBuyManaDialog'

const choose = (over: Partial<Extract<ShopBuyManaStep, { kind: 'choose' }>> = {}): ShopBuyManaStep => ({
  kind: 'choose',
  network: 'polygon',
  amount: '',
  onNetwork: vi.fn(),
  onAmount: vi.fn(),
  onContinue: vi.fn(),
  ...over
})

/** The dialog's choose step holding its own amount, as a caller does. */
function Holding({ onContinue = vi.fn() }: { onContinue?: () => void }) {
  const [amount, setAmount] = useState('')
  return (
    <ShopBuyManaDialog
      step={{ kind: 'choose', network: 'polygon', amount, onNetwork: vi.fn(), onAmount: setAmount, onContinue }}
      onClose={() => undefined}
    />
  )
}

describe('buyManaAmount', () => {
  it('reads a positive amount, and nothing else', () => {
    expect(buyManaAmount('50')).toBe(50)
    expect(buyManaAmount(' 12.5 ')).toBe(12.5)
    expect(buyManaAmount('75.50')).toBe(75.5)
    expect(buyManaAmount('.5')).toBe(0.5)
    expect(buyManaAmount('007')).toBe(7)
    expect(buyManaAmount('  75  ')).toBe(75)
    for (const text of ['', ' ', '0', '0.00', '-3', 'abc', '1e400', '1e3', '1e-9', '0x64', '1.234', '1,000', '+5', '1.', '.', '12345678', 'Infinity'])
      expect(buyManaAmount(text)).toBeNull()
  })
})

describe('ShopBuyManaDialog', () => {
  describe('when choosing the network and the amount', () => {
    it('should pick a network and a preset, and continue only with an amount', () => {
      const step = choose()
      const view = render(<ShopBuyManaDialog step={step} onClose={() => undefined} />)
      expect(screen.getByRole('radio', { name: /Polygon MANA/ })).toBeChecked()
      fireEvent.click(screen.getByRole('radio', { name: /Ethereum MANA/ }))
      expect(step.kind === 'choose' && step.onNetwork).toHaveBeenCalledWith('ethereum')
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: '$100' }))
      expect(step.kind === 'choose' && step.onAmount).toHaveBeenCalledWith('100')

      const picked = choose({ amount: '100' })
      view.rerender(<ShopBuyManaDialog step={picked} onClose={() => undefined} />)
      expect(screen.getByRole('button', { name: '$100' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('textbox', { name: 'Other amount in USD' })).toHaveValue('')
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(picked.kind === 'choose' && picked.onContinue).toHaveBeenCalledTimes(1)
    })

    it('should keep every character typed, also when the text passes through a preset', () => {
      const onContinue = vi.fn()
      render(<Holding onContinue={onContinue} />)
      const field = screen.getByRole('textbox', { name: 'Other amount in USD' })
      for (const amount of ['500', '2500', '1000']) {
        let text = ''
        fireEvent.change(field, { target: { value: '' } })
        for (const key of amount) {
          text += key
          fireEvent.change(field, { target: { value: text } })
          expect(field).toHaveValue(text)
        }
        expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
        for (const preset of ['$50', '$100', '$250']) expect(screen.getByRole('button', { name: preset })).toHaveAttribute('aria-pressed', 'false')
      }
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(onContinue).toHaveBeenCalledTimes(1)
      // A preset after typing: the field empties and the preset is pressed.
      fireEvent.click(screen.getByRole('button', { name: '$250' }))
      expect(field).toHaveValue('')
      expect(screen.getByRole('button', { name: '$250' })).toHaveAttribute('aria-pressed', 'true')
      // Typing after a preset: the field shows the text from its first character, and the preset lets go.
      fireEvent.change(field, { target: { value: '5' } })
      expect(field).toHaveValue('5')
      expect(screen.getByRole('button', { name: '$250' })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    })

    it('should say what an amount looks like when the text cannot become one, but not while the cents are coming', () => {
      render(<Holding />)
      const field = screen.getByRole('textbox', { name: 'Other amount in USD' })
      fireEvent.change(field, { target: { value: '75.' } })
      expect(screen.queryByText('Enter an amount in dollars, like 75 or 75.50.')).toBeNull()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
      fireEvent.change(field, { target: { value: '1e3' } })
      expect(screen.getByText('Enter an amount in dollars, like 75 or 75.50.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
      // A zero that can still grow says nothing; a finished one says why it can't be bought.
      for (const text of ['0', '0.0', '.0']) {
        fireEvent.change(field, { target: { value: text } })
        expect(screen.queryByText(/^Enter an amount/)).toBeNull()
      }
      fireEvent.change(field, { target: { value: '0.00' } })
      expect(screen.getByText('Enter an amount greater than $0.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    })

    it('should keep a typed amount in the field and say why the widget did not open', () => {
      render(<ShopBuyManaDialog step={choose({ amount: '75', error: 'Card purchases are not available right now.' })} onClose={() => undefined} />)
      expect(screen.getByRole('textbox', { name: 'Other amount in USD' })).toHaveValue('75')
      expect(screen.getByRole('alert')).toHaveTextContent('Card purchases are not available right now.')
    })
  })

  describe('when the widget is open', () => {
    it("should show Transak's checkout in a frame that may use the camera and payments", () => {
      render(<ShopBuyManaDialog step={{ kind: 'widget', url: 'https://global.transak.com/?sessionId=s-1' }} onClose={() => undefined} />)
      const frame = screen.getByTitle('Transak checkout')
      expect(frame).toHaveAttribute('src', 'https://global.transak.com/?sessionId=s-1')
      expect(frame).toHaveAttribute('allow', 'camera;microphone;payment')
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
