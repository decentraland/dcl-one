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

  it('should read each result out with the row it belongs to', () => {
    const checks = (state: ShopEthereumFunds | 'checking') => (
      <ShopEthereumChecks subject="This item" funds={state} onContinue={noop} onRetry={noop} onClose={noop} />
    )
    const { rerender } = render(checks('checking'))
    const live = screen.getByText('MANA on Ethereum').parentElement as HTMLElement
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toHaveAttribute('aria-atomic', 'true')
    expect(live).toHaveTextContent('MANA on EthereumChecking…')
    rerender(checks(funds({ mana: { needed: 120n * MANA, balance: 50n * MANA } })))
    // The same live node, so the change is announced, and its row's name comes with it.
    expect(screen.getByText('MANA on Ethereum').parentElement).toBe(live)
    expect(live).toHaveTextContent('MANA on Ethereum120 needed · you have 50')
  })

  it('should keep Continue off while either check is not ready', () => {
    const { rerender } = render(
      <ShopEthereumChecks
        subject="This item"
        funds={funds({ mana: { needed: 120n * MANA, balance: null } })}
        onContinue={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
    expect(row('ETH for the network fee')).toHaveAttribute('data-check', 'ready')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    rerender(<ShopEthereumChecks subject="This item" funds={funds({ eth: null })} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(row('MANA on Ethereum')).toHaveAttribute('data-check', 'ready')
    expect(row('ETH for the network fee')).toHaveAttribute('data-check', 'unknown')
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
    expect(box).toHaveTextContent('Price120 MANA')
    expect(box).toHaveTextContent('Network feeabout 0.0012 ETHup to 0.0038 · Authorize MANA + Buy')
    // The balances after it read as one more sum to check, so the confirmation leaves them out.
    expect(box).not.toHaveTextContent('After this purchase')
    expect(box).toHaveTextContent('Authorize MANA: lets the Marketplace take the 120 MANA (once).')
    expect(box).toHaveTextContent('Buy: the LAND comes to your account.')
    expect(box).toHaveTextContent('confirming here sends both from your email account.')
    expect(box).not.toHaveTextContent('≈')
  })

  it('should show the price and the fee in USD beside them when the rates are given', () => {
    render(review({ usd: USD }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('Price120 MANA≈ $36.00')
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

  it('should list the figures as terms and name their MANA for a screen reader', () => {
    render(review())
    expect(screen.getByText('Price').tagName).toBe('DT')
    expect(screen.getByText('Network fee').tagName).toBe('DT')
    const price = screen.getByText('Price').nextElementSibling as HTMLElement
    expect(price.tagName).toBe('DD')
    expect(price).toHaveTextContent('120 MANA')
    expect(price.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it("should show the item's picture with its rarity, and never a paragraph inside a line", () => {
    const { container } = render(review({ item: { name: 'Cap', kind: 'Wearable', image: null, rarity: 'epic' } }))
    expect(container.querySelector('[data-rarity="epic"]')).not.toBeNull()
    expect(screen.getByTestId('ethereum-review').querySelector('span p')).toBeNull()
    expect(screen.getByText('Cap').tagName).toBe('SPAN')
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

  it('should not confirm the new fee twice while it is being sent', () => {
    const onConfirmFee = vi.fn()
    render(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [{ step: 'buy', state: 'waiting' }],
          confirmedMax: micro(3800),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(21000)
        }}
        onConfirmFee={onConfirmFee}
        busy
        onClose={noop}
      />
    )
    const confirm = screen.getByRole('button', { name: /Confirm the new fee/ })
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(onConfirmFee).not.toHaveBeenCalled()
  })

  it('should warn when the ETH no longer covers the new fee, and offer Buy ETH', () => {
    const onBuyEth = vi.fn()
    const short = {
      kind: 'fee-moved',
      steps: [{ step: 'buy', state: 'waiting' }],
      confirmedMax: micro(3800),
      fee: { likely: micro(1600), max: micro(5100) },
      ethBalance: micro(4000)
    } as const
    const { rerender } = render(<ShopEthereumSend state={short} onConfirmFee={noop} onBuyEth={onBuyEth} onClose={noop} />)
    const warning = screen.getByText('You need more ETH for the new fee.').closest('[data-tone]') as HTMLElement
    expect(warning).toHaveAttribute('data-tone', 'warning')
    // At the alert's end, beside the message rather than inside it.
    expect(warning).toHaveAttribute('data-control')
    expect(screen.getByText('You need more ETH for the new fee.')).not.toContainElement(screen.getByRole('button', { name: 'Buy ETH' }))
    fireEvent.click(within(warning).getByRole('button', { name: 'Buy ETH' }))
    expect(onBuyEth).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toBeDisabled()
    rerender(<ShopEthereumSend state={short} onConfirmFee={noop} onClose={noop} />)
    expect(screen.queryByRole('button', { name: 'Buy ETH' })).toBeNull()
    rerender(<ShopEthereumSend state={{ ...short, ethBalance: micro(21000) }} onConfirmFee={noop} onBuyEth={onBuyEth} onClose={noop} />)
    expect(screen.queryByText('You need more ETH for the new fee.')).toBeNull()
  })

  it('should end on the purchase complete as the other purchases do: the item, what each step cost, My items and Continue shopping', () => {
    const onClose = vi.fn()
    const onMyItems = vi.fn()
    const complete = {
      kind: 'complete',
      item: { name: 'Cyberpunk Estate North', kind: 'Estate', image: 'https://example.com/estate.png', rarity: 'epic' },
      price: 13_500n * MANA,
      steps: [
        { step: 'approve', state: 'confirmed', fee: micro(800) },
        { step: 'buy', state: 'confirmed', fee: micro(1100) }
      ]
    } as const
    const { rerender } = render(
      <ShopEthereumSend state={complete} txUrl="https://etherscan.io/tx/0x4" onMyItems={onMyItems} onClose={onClose} />
    )
    const dialog = screen.getByRole('dialog', { name: 'Purchase complete!' })
    expect(screen.getByRole('status')).toHaveTextContent('Your purchase was successful! You can find it in the My Items tab.')
    // The item as the cart draws it (the NAME purchase ends the same way): its picture with its rarity, its name, what
    // it is and its price, above the line.
    const card = screen.getByTestId('ethereum-complete-item')
    expect(card).toHaveTextContent('Cyberpunk Estate NorthEstate')
    expect(card).toHaveTextContent('13,500')
    expect(card.querySelector('img')).toHaveAttribute('src', 'https://example.com/estate.png')
    expect(card.compareDocumentPosition(screen.getByRole('status')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.0008 ETH')
    expect(send).toHaveTextContent('Boughtfee paid · 0.0011 ETH')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0x4')
    expect(within(send).queryByRole('button')).toBeNull()
    const buttons = within(dialog)
      .getAllByRole('button')
      .filter((button) => button.textContent !== '')
    expect(buttons.map((button) => button.textContent)).toEqual(['My items', 'Continue shopping'])
    fireEvent.click(buttons[0])
    expect(onMyItems).toHaveBeenCalledOnce()
    fireEvent.click(buttons[1])
    expect(onClose).toHaveBeenCalledOnce()
    rerender(<ShopEthereumSend state={complete} onClose={onClose} />)
    expect(screen.queryByRole('button', { name: 'My items' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'View on Etherscan' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue shopping' })).toBeInTheDocument()
  })

  it('should read a balance that covers the new fee as covering it', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [{ step: 'buy', state: 'waiting' }],
          confirmedMax: micro(910),
          fee: { likely: micro(1000), max: micro(1010) },
          ethBalance: micro(1050)
        }}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('up to 0.00101 · you have 0.00105')
    expect(send).toHaveTextContent('You confirmedup to 0.00091 ETH')
    expect(send).toHaveTextContent('about 0.001 ETH')
    expect(screen.getByText('You confirmed').tagName).toBe('DT')
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toBeEnabled()
  })

  it('should not say nothing was charged when the buy was stopped after the approval went through', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'rejected',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ]
        }}
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('The rest of your purchase was stopped before it was sent.')
    expect(send).not.toHaveTextContent('Nothing was charged')
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.0008 ETH')
    expect(send).not.toHaveTextContent('the fee is paid even when a step fails')
    expect(send).toHaveTextContent('The approval stays: a new try skips it.')
  })

  it('should say the dropped transaction cost nothing, even after a paid approval', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'dropped',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ]
        }}
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('Another transaction from your account took its place. Nothing was charged for it.')
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.0008 ETH')
    expect(send).toHaveTextContent('The approval stays: a new try skips it.')
    expect(send).not.toHaveTextContent('the fee is paid even when a step fails')
  })

  it('should announce where the purchase stands from the same status as it changes', () => {
    const feeMoved = {
      kind: 'fee-moved',
      steps: [{ step: 'buy', state: 'waiting' }],
      confirmedMax: micro(3800),
      fee: { likely: micro(1600), max: micro(5100) },
      ethBalance: micro(21000)
    } as const
    const { rerender } = render(<ShopEthereumSend state={{ kind: 'sending', steps: [{ step: 'buy', state: 'sent' }] }} onClose={noop} />)
    // The Spinner is a status too; the purchase's own is the paragraph.
    const status = screen.getAllByRole('status').find((node) => node.tagName === 'P') as HTMLElement
    expect(status).toHaveTextContent("Sent to Ethereum. It can take a few minutes; closing this doesn't stop it.")
    // Each state's text lands in that same mounted node, so it is announced rather than mounted silently.
    rerender(<ShopEthereumSend state={feeMoved} onClose={noop} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('Ethereum got busier before we sent your purchase')
    rerender(<ShopEthereumSend state={{ kind: 'failed', reason: 'reverted', steps: [] }} onClose={noop} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('The network turned the purchase down')
    rerender(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onClose={noop} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent("Ethereum hasn't confirmed your purchase yet.")
    rerender(
      <ShopEthereumSend
        state={{
          kind: 'complete',
          item: { name: 'Pixel Cap', kind: 'Wearable' },
          price: 120n * MANA,
          steps: [{ step: 'buy', state: 'confirmed', fee: micro(1100) }]
        }}
        onClose={noop}
      />
    )
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('Your purchase was successful!')
  })

  it('should offer no new try while Ethereum has not confirmed it', () => {
    const onClose = vi.fn()
    render(<ShopEthereumSend state={{ kind: 'unconfirmed' }} txUrl="https://etherscan.io/tx/0x3" onClose={onClose} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('It can still go through: check Etherscan before trying again.')
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toBeInTheDocument()
    const buttons = within(screen.getByTestId('ethereum-send')).getAllByRole('button')
    // "Done", not a second "Close": the title bar's close already has that name.
    expect(buttons.map((button) => button.textContent)).toEqual(['Done'])
    fireEvent.click(buttons[0])
    expect(onClose).toHaveBeenCalledOnce()
  })
})
