import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopEthereumChecks } from './ShopEthereumChecks'
import { ShopEthereumReview } from './ShopEthereumReview'
import { ShopEthereumSend } from './ShopEthereumSend'
import type { ShopEthereumFunds } from './shopEthereumFunds'

const MANA = 10n ** 18n
const micro = (n: number) => BigInt(n) * 10n ** 12n
const noop = () => undefined
// $0.30 a MANA and $3,400.12345678 an ETH, at a price feed's eight decimals.
const USD = { mana: { rate: 30_000_000n, decimals: 8 }, eth: { rate: 340_012_345_678n, decimals: 8 } }

const funds = (over: Partial<ShopEthereumFunds> = {}): ShopEthereumFunds => ({
  mana: { needed: 120n * MANA, balance: 150n * MANA },
  eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: micro(21000) },
  ...over
})

describe('ShopEthereumChecks', () => {
  const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement

  it('should let the purchase go on only when both checks are ready', () => {
    const onContinue = vi.fn()
    render(<ShopEthereumChecks subject="This item" funds={funds()} onContinue={onContinue} onRetry={noop} onClose={noop} />)
    expect(screen.getByTestId('ethereum-checks')).toHaveTextContent('This item is sold on Ethereum.')
    expect(row('MANA on Ethereum')).toHaveTextContent('120 needed · you have 150 Ready')
    expect(row('ETH for the network fee')).toHaveTextContent('About 0.0012 ETH (up to 0.0038) · you have 0.021 Ready')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('should offer Buy ETH on a short ETH row and keep Continue off', () => {
    const onBuyEth = vi.fn()
    render(
      <ShopEthereumChecks
        subject="This item"
        funds={funds({ eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: micro(500) } })}
        onContinue={noop}
        onBuyEth={onBuyEth}
        onRetry={noop}
        onClose={noop}
      />
    )
    expect(row('ETH for the network fee')).toHaveAttribute('data-check', 'short')
    fireEvent.click(within(row('ETH for the network fee')).getByRole('button', { name: 'Buy ETH' }))
    expect(onBuyEth).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('should offer nothing on a short row without a way to get more', () => {
    render(
      <ShopEthereumChecks
        subject="This LAND"
        funds={funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })}
        onContinue={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
    expect(within(row('MANA on Ethereum')).queryByRole('button')).toBeNull()
    expect(row('MANA on Ethereum')).toHaveTextContent('120 needed · you have 40')
  })

  it('should offer Try again on a read that failed, never Ready', () => {
    const onRetry = vi.fn()
    render(
      <ShopEthereumChecks
        subject="This LAND"
        funds={funds({ eth: { likelyFee: 1n, maxFee: 2n, balance: null } })}
        onContinue={noop}
        onRetry={onRetry}
        onClose={noop}
      />
    )
    const eth = row('ETH for the network fee')
    expect(eth).toHaveTextContent("We couldn't check your ETH balance")
    expect(eth).not.toHaveTextContent('Ready')
    fireEvent.click(within(eth).getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('should keep Continue off while the checks are read', () => {
    render(<ShopEthereumChecks subject="This item" funds="checking" onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(screen.getByRole('status', { name: 'Checking MANA on Ethereum' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Checking ETH for the network fee' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })
})

describe('ShopEthereumReview', () => {
  const review = (over: Partial<Parameters<typeof ShopEthereumReview>[0]> = {}) => (
    <ShopEthereumReview
      item={{ name: 'Parcel 12,-34', kind: 'LAND' }}
      spender="the Marketplace"
      price={120n * MANA}
      fee={{ likely: micro(1200), max: micro(3800) }}
      balance={{ mana: 150n * MANA, eth: micro(21000) }}
      steps={['approve', 'buy']}
      onConfirm={noop}
      onClose={noop}
      {...over}
    />
  )

  it('should show the price, the fee and the balances after it, and the two steps it sends', () => {
    render(review())
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('LAND · sold on Ethereum')
    expect(box).toHaveTextContent('Price 120')
    expect(box).toHaveTextContent('Network feeabout 0.0012 ETHup to 0.0038 · Authorize MANA + Buy')
    expect(box).toHaveTextContent('After this purchase 30 · about 0.0198 ETH')
    expect(box).toHaveTextContent('Authorize MANA: lets the Marketplace take the 120 MANA (once).')
    expect(box).toHaveTextContent('Buy: the LAND comes to your account.')
    expect(box).toHaveTextContent('confirming here sends both from your email account.')
    expect(box).not.toHaveTextContent('≈')
  })

  it('should show the price and the fee in USD beside them when the rates are given', () => {
    render(review({ usd: USD }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('Price 120≈ $36.00')
    expect(box).toHaveTextContent('Network feeabout 0.0012 ETH≈ $4.09up to 0.0038')
  })

  it('should send one step when the MANA is already allowed', () => {
    const onConfirm = vi.fn()
    render(review({ steps: ['buy'], item: { name: 'Cap', kind: 'Wearable' }, onConfirm }))
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByTestId('ethereum-review')).toHaveTextContent('confirming here sends it from your email account.')
    fireEvent.click(screen.getByRole('button', { name: 'Buy' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should not confirm twice while it is being sent', () => {
    render(review({ busy: true }))
    expect(screen.getByRole('button', { name: /Authorize and buy/ })).toBeDisabled()
  })
})

describe('ShopEthereumSend', () => {
  it('should ask to keep the dialog open until every step is sent', () => {
    render(
      <ShopEthereumSend
        state={{ kind: 'sending', steps: [{ step: 'approve', state: 'sent' }, { step: 'buy', state: 'waiting' }] }}
        txUrl="https://etherscan.io/tx/0x1"
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('keep this open until the purchase is sent.')
    expect(send).toHaveTextContent('Authorizing MANA: waiting for the network')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0x1')
  })

  it("should say closing doesn't stop it once every step is sent", () => {
    render(
      <ShopEthereumSend
        state={{ kind: 'sending', steps: [{ step: 'approve', state: 'confirmed' }, { step: 'buy', state: 'sent' }] }}
        onClose={noop}
      />
    )
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent("closing this doesn't stop it.")
    expect(screen.queryByRole('link', { name: 'View on Etherscan' })).toBeNull()
  })

  it('should ask again for a fee that rose, and only when the ETH covers it', () => {
    const onConfirmFee = vi.fn()
    const { rerender } = render(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'waiting' },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3800),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(21000)
        }}
        onConfirmFee={onConfirmFee}
        onClose={noop}
      />
    )
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('Nothing was sent and nothing was charged.')
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('up to 0.0051 · you have 0.021')
    expect(screen.queryByText(/not sent yet/)).toBeNull()
    expect(screen.queryByText(/the approval stays/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm the new fee' }))
    expect(onConfirmFee).toHaveBeenCalledOnce()
    rerender(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'waiting' },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3800),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(4000)
        }}
        onConfirmFee={onConfirmFee}
        onClose={noop}
      />
    )
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toBeDisabled()
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('You need more ETH for the new fee.')
  })

  it('should say what went through when the fee rose after the approval', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3000),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(21000)
        }}
        usd={USD}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('Nothing else was sent.')
    expect(send).not.toHaveTextContent('nothing was charged')
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.0008 ETH')
    expect(send).toHaveTextContent('Buying: not sent yet')
    expect(send).toHaveTextContent('about 0.0016 ETH≈ $5.45')
    expect(send).toHaveTextContent('If you cancel, the approval stays: a new try skips it.')
  })

  it('should show what each step cost when the buy was turned down after the approval', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'reverted',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'failed', fee: micro(1100) }
          ]
        }}
        txUrl="https://etherscan.io/tx/0x2"
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent("Your MANA wasn't spent.")
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.0008 ETH')
    expect(send).toHaveTextContent('Buy turned downfee spent · 0.0011 ETH')
    expect(send).toHaveTextContent('The approval stays: a new try skips it.')
  })

  it('should say nothing was charged when it stopped before anything was sent', () => {
    render(<ShopEthereumSend state={{ kind: 'failed', reason: 'rejected', steps: [] }} onClose={noop} />)
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('Nothing was charged.')
    expect(send).not.toHaveTextContent('the fee is paid')
  })

  it('should offer no new try while Ethereum has not confirmed it', () => {
    const onClose = vi.fn()
    render(<ShopEthereumSend state={{ kind: 'unconfirmed' }} txUrl="https://etherscan.io/tx/0x3" onClose={onClose} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('It can still go through: check Etherscan before trying again.')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toBeInTheDocument()
    const buttons = within(screen.getByTestId('ethereum-send')).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(['Close'])
    fireEvent.click(buttons[0])
    expect(onClose).toHaveBeenCalledOnce()
  })
})
