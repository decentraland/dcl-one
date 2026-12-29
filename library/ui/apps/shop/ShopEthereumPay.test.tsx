import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopEthereumChecks } from './ShopEthereumChecks'
import { ShopEthereumFundsCheck } from './ShopEthereumFundsCheck'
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
    expect(row('ETH for the network fee')).toHaveTextContent('About 0.0012 ETH Up to 0.0038 ETH · you have 0.021 Ready')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('should show the network fee in USD too once ETH/USD is known, and in ETH alone before', () => {
    const { rerender } = render(<ShopEthereumChecks subject="This item" funds={funds()} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(row('ETH for the network fee')).toHaveTextContent('About 0.0012 ETH Up to 0.0038 ETH · you have 0.021 Ready')
    rerender(<ShopEthereumChecks subject="This item" funds={funds()} ethUsd={USD.eth} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(row('ETH for the network fee')).toHaveTextContent('About 0.0012 ETH (≈ $4.09) Up to 0.0038 ETH · you have 0.021 Ready')
    // Only the fee: the MANA row shows no USD.
    expect(row('MANA on Ethereum')).not.toHaveTextContent('$')
  })

  it("should draw an email account's fee on two lines with or without the rate, and a wallet's on one", () => {
    const { rerender } = render(<ShopEthereumChecks subject="This item" funds={funds()} onContinue={noop} onRetry={noop} onClose={noop} />)
    // The same two lines before the rate arrives and after: the row keeps its height.
    expect(row('ETH for the network fee').querySelectorAll('br')).toHaveLength(1)
    rerender(<ShopEthereumChecks subject="This item" funds={funds()} ethUsd={USD.eth} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(row('ETH for the network fee').querySelectorAll('br')).toHaveLength(1)
    expect(row('MANA on Ethereum').querySelectorAll('br')).toHaveLength(0)
    rerender(<ShopEthereumFundsCheck funds={{ mana: { needed: 0n, balance: 0n }, eth: funds().eth }} feeOnly walletFee ethUsd={USD.eth} onRetry={noop} />)
    expect(row('ETH for the network fee')).toHaveTextContent('About 0.0012 ETH (≈ $4.09) · you have 0.021')
    expect(row('ETH for the network fee').querySelectorAll('br')).toHaveLength(0)
  })

  it('should name a rent for what it is', () => {
    render(<ShopEthereumChecks purpose="rent" subject="This LAND" funds={funds()} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(screen.getByRole('dialog', { name: 'Rent on Ethereum' })).toBeInTheDocument()
    expect(screen.getByTestId('ethereum-checks')).toHaveTextContent('This LAND is rented on Ethereum. Your email account pays it directly')
    expect(screen.getByTestId('ethereum-checks')).not.toHaveTextContent(/sold/)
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

  it('should open only the order on its way once the token was reported as stolen', () => {
    const onBuyEth = vi.fn()
    render(
      <ShopEthereumChecks
        subject="This LAND"
        reported
        funds={funds({ mana: { needed: 120n * MANA, balance: 0n }, eth: { likelyFee: 1n, maxFee: 2n, balance: 0n } })}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={onBuyEth}
        onItsWay={{ eth: true }}
        address="0x0000000000000000000000000000000000000001"
        onRetry={noop}
        onClose={noop}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('This item was reported as stolen')
    fireEvent.click(screen.getByRole('button', { name: 'View status' }))
    expect(onBuyEth).toHaveBeenCalledOnce()
    for (const name of ['Buy MANA', 'Copy address', 'Continue']) expect(screen.queryByRole('button', { name })).toBeNull()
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

  it('should keep Continue off while the checks are read, each row saying so once', () => {
    render(<ShopEthereumChecks subject="This item" funds="checking" onContinue={noop} onRetry={noop} onClose={noop} />)
    // The rows' own text is announced; their spinners only show it, so nothing says it twice.
    expect(row('MANA on Ethereum')).toHaveTextContent('MANA on EthereumChecking…')
    expect(row('ETH for the network fee')).toHaveTextContent('ETH for the network feeChecking…')
    expect(screen.queryAllByRole('status')).toEqual([])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  describe('when the button that held the focus goes away', () => {
    const checks = (state: ShopEthereumFunds | 'checking', over: { onBuyMana?: () => void } = {}) => (
      <ShopEthereumChecks subject="This item" funds={state} onContinue={noop} onRetry={noop} onClose={noop} {...over} />
    )
    const rowText = (name: string) => screen.getByText(name).parentElement as HTMLElement

    it('should keep the focus in its row when Try again turns into checking', () => {
      const { rerender } = render(checks(funds({ mana: { needed: 120n * MANA, balance: null } })))
      const retry = within(row('MANA on Ethereum')).getByRole('button', { name: 'Try again' })
      retry.focus()
      rerender(checks('checking'))
      expect(retry).not.toBeInTheDocument()
      expect(document.activeElement).toBe(rowText('MANA on Ethereum'))
    })

    it('should keep the focus in its row when the row it tops up turns ready', () => {
      const short = funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })
      const { rerender } = render(checks(short, { onBuyMana: noop }))
      within(row('MANA on Ethereum')).getByRole('button', { name: 'Buy MANA' }).focus()
      rerender(checks(funds(), { onBuyMana: noop }))
      expect(document.activeElement).toBe(rowText('MANA on Ethereum'))
      expect(row('MANA on Ethereum')).toHaveTextContent('Ready')
    })

    it('should leave the focus where it went, such as a top-up dialog, when the balance is read again', () => {
      const short = funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })
      const { rerender } = render(checks(short, { onBuyMana: noop }))
      within(row('MANA on Ethereum')).getByRole('button', { name: 'Buy MANA' }).focus()
      // The Buy MANA dialog takes the focus.
      const topUp = document.createElement('button')
      document.body.append(topUp)
      topUp.focus()
      rerender(checks(funds(), { onBuyMana: noop }))
      expect(document.activeElement).toBe(topUp)
      topUp.remove()
    })

    it('should leave the focus in a frame it moved to, such as the Buy MANA widget', () => {
      const short = funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })
      const { rerender } = render(checks(short, { onBuyMana: noop }))
      const buy = within(row('MANA on Ethereum')).getByRole('button', { name: 'Buy MANA' })
      buy.focus()
      // Focus moving into another document's frame names no element here.
      fireEvent.blur(buy, { relatedTarget: null })
      const frame = document.createElement('iframe')
      document.body.append(frame)
      const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame)
      try {
        rerender(checks(funds(), { onBuyMana: noop }))
      } finally {
        active.mockRestore()
        frame.remove()
      }
      // The row didn't take it.
      expect(document.activeElement).not.toBe(rowText('MANA on Ethereum'))
    })

    it('should keep the focus in its row when the row turns ready while the window is away, such as in a Buy MANA tab', () => {
      const short = funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })
      const { rerender } = render(checks(short, { onBuyMana: noop }))
      const buy = within(row('MANA on Ethereum')).getByRole('button', { name: 'Buy MANA' })
      buy.focus()
      // The window losing the focus names no element, and the button stays this document's focus.
      fireEvent.blur(buy, { relatedTarget: null })
      rerender(checks(funds(), { onBuyMana: noop }))
      expect(document.activeElement).toBe(rowText('MANA on Ethereum'))
    })

    it('should give the focus back to the row whose button last held it', () => {
      const onRetry = vi.fn()
      const both = funds({
        mana: { needed: 120n * MANA, balance: 40n * MANA },
        eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: null }
      })
      const view = (state: ShopEthereumFunds | 'checking') => (
        <ShopEthereumChecks subject="This item" funds={state} onContinue={noop} onBuyMana={noop} onRetry={onRetry} onClose={noop} />
      )
      const { rerender } = render(view(both))
      const buy = within(row('MANA on Ethereum')).getByRole('button', { name: 'Buy MANA' })
      buy.focus()
      // Back to the page, naming no element: the MANA row stays the last to have held it, until another row takes it.
      buy.blur()
      const retry = within(row('ETH for the network fee')).getByRole('button', { name: 'Try again' })
      retry.focus()
      fireEvent.click(retry)
      expect(onRetry).toHaveBeenCalledOnce()
      rerender(view('checking'))
      expect(document.activeElement).toBe(rowText('ETH for the network fee'))
    })

    it('should not take the focus when no button of its held it', () => {
      const { rerender } = render(checks(funds({ mana: { needed: 120n * MANA, balance: null } })))
      expect(document.activeElement).toBe(document.body)
      rerender(checks('checking'))
      expect(document.activeElement).toBe(document.body)
    })

    it('should not take the focus from elsewhere when a row changes', () => {
      const { rerender } = render(checks(funds({ mana: { needed: 120n * MANA, balance: null } })))
      const close = screen.getByRole('button', { name: /close/i })
      close.focus()
      rerender(checks('checking'))
      expect(document.activeElement).toBe(close)
    })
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
    expect(box).toHaveTextContent('Authorize MANA: lets the Marketplace spend the 120 MANA.')
    expect(box).toHaveTextContent('Buy: the LAND comes to your account.')
    expect(box).toHaveTextContent('Confirming here sends both from your email account.')
    expect(box).not.toHaveTextContent('≈')
  })

  it.each([
    [['approve', 'rent'], 'Authorize and rent', 30],
    [['rent'], 'Rent', 1]
  ] as const)('should confirm a rent for its days with %j', (steps, action, days) => {
    const onConfirm = vi.fn()
    render(review({ purpose: 'rent', rentDays: days, spender: 'the Rentals contract', steps: [...steps], onConfirm }))
    expect(screen.getByRole('dialog', { name: 'Confirm your rental' })).toBeInTheDocument()
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('LAND · rented on Ethereum')
    expect(box).toHaveTextContent(`Price for ${days} ${days === 1 ? 'day' : 'days'}120 MANA`)
    expect(box).not.toHaveTextContent(/purchase|sold/)
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it.each([
    [30, 'Rent: pays the 120 MANA and starts your 30-day rental.'],
    [1, 'Rent: pays the 120 MANA and starts your 1-day rental.']
  ] as const)("should say of a rent's step what it pays and how long it rents, whoever operates it (%i days)", (days, text) => {
    render(review({ purpose: 'rent', rentDays: days, spender: 'the Rentals contract', steps: ['approve', 'rent'] }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent(text)
    expect(box).not.toHaveTextContent(/yours to use/)
  })

  it('should show the price and the fee in USD beside them when the rates are given', () => {
    render(review({ usd: USD }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('Price120 MANA≈ $36.00')
    expect(box).toHaveTextContent('Network feeabout 0.0012 ETH≈ $4.09up to 0.0038')
  })

  it('should work the fee in USD out from the ETH figure as it reads, rounded up, not from the fee before rounding', () => {
    // 0.00201 ETH reads 0.0021: its USD is 0.0021's ($7.15), not 0.00201's ($6.84).
    render(review({ usd: USD, fee: { likely: micro(2010), max: micro(3800) } }))
    expect(screen.getByTestId('ethereum-review')).toHaveTextContent('Network feeabout 0.0021 ETH≈ $7.15up to 0.0038')
  })

  it('should send one step when the MANA is already allowed', () => {
    const onConfirm = vi.fn()
    render(review({ steps: ['buy'], item: { name: 'Cap', kind: 'Wearable' }, onConfirm }))
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByTestId('ethereum-review')).toHaveTextContent('Confirming here sends it from your email account.')
    fireEvent.click(screen.getByRole('button', { name: 'Buy' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should not confirm twice while it is being sent, and keep the focus on its button', () => {
    const onConfirm = vi.fn()
    const { rerender } = render(review({ onConfirm }))
    const confirm = screen.getByRole('button', { name: /Authorize and buy/ })
    confirm.focus()
    fireEvent.click(confirm)
    rerender(review({ onConfirm, busy: true }))
    // Guarded, not disabled: a disabled button would drop the keyboard focus out of the dialog.
    expect(confirm).not.toBeDisabled()
    expect(confirm).toHaveAttribute('aria-disabled', 'true')
    expect(document.activeElement).toBe(confirm)
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should show the exact price, as the purchase complete does, in its figure and in what it authorizes', () => {
    render(review({ price: 120_005n * 10n ** 15n }))
    const box = screen.getByTestId('ethereum-review')
    expect(screen.getByText('Price').nextElementSibling).toHaveTextContent('120.005 MANA')
    expect(box).toHaveTextContent('spend the 120.005 MANA')
    expect(box).not.toHaveTextContent('120.01')
  })

  it('should name the most the approve step lets the spender spend when it authorizes more than the price', () => {
    // A price set in USD: the approve step authorizes its cap, and the line says so beside the spender.
    render(review({ approve: 125n * MANA }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('Authorize MANA: lets the Marketplace spend up to 125 MANA.')
    expect(box).toHaveTextContent('Price120 MANA')
    // An authorization is not used up once: spending 120 of 125 leaves 5 authorized, so it never says "once".
    expect(box.textContent).not.toMatch(/\bonce\b/i)
  })

  it('should name the price in the approve step when it authorizes exactly the price', () => {
    render(review({ approve: 120n * MANA }))
    const box = screen.getByTestId('ethereum-review')
    expect(box).toHaveTextContent('Authorize MANA: lets the Marketplace spend the 120 MANA.')
    expect(box.textContent).not.toMatch(/\bonce\b/i)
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
  it('should say it is sending once: its spinner only shows it', () => {
    render(<ShopEthereumSend state={{ kind: 'sending', steps: [{ step: 'buy', state: 'sent' }] }} onClose={noop} />)
    expect(screen.getAllByRole('status')).toHaveLength(1)
  })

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
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toHaveAttribute('aria-disabled', 'true')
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

  it('should work a new fee in USD out from its about figure as it reads, rounded up', () => {
    // 0.001601 ETH reads 0.0017: its USD is 0.0017's ($5.79), not 0.001601's ($5.45).
    render(
      <ShopEthereumSend
        state={{ kind: 'fee-moved', steps: [{ step: 'buy', state: 'waiting' }], confirmedMax: micro(3000), fee: { likely: micro(1601), max: micro(5100) }, ethBalance: micro(21000) }}
        usd={USD}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
    expect(screen.getByText('Network fee now').nextElementSibling).toHaveTextContent('about 0.0017 ETH≈ $5.79')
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
    expect(send.querySelector('img')?.getAttribute('src')).toMatch(/illustration-error-cross\.png$/)
    expect(send).toHaveTextContent('Nothing was charged.')
    expect(send).not.toHaveTextContent('the fee is paid')
  })

  it.each([
    ['sold', 'Someone else bought it first'],
    ['listing-ended', 'The listing is no longer available'],
    ['name-taken', 'Someone else registered this NAME first'],
    ['reported', 'This item was reported as stolen']
  ] as const)('should say why it was stopped before anything was sent when the check found it %s', (cause, lead) => {
    render(<ShopEthereumSend state={{ kind: 'failed', reason: 'rejected', cause, steps: [] }} onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent(`${lead}, so nothing was sent. Nothing was charged.`)
  })

  it("should say once that nothing went when the seller isn't selling it", () => {
    render(<ShopEthereumSend state={{ kind: 'failed', reason: 'rejected', cause: 'not-selling', steps: [] }} onClose={noop} />)
    expect(screen.getByText("The seller isn't selling this item right now. Nothing was charged.")).toBeInTheDocument()
  })

  it('should say why the rest was stopped after a paid approval, without saying nothing was charged', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'rejected',
          cause: 'sold',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ]
        }}
        onClose={noop}
      />
    )
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent("Someone else bought it first, so the rest of your purchase wasn't sent.")
    expect(send).not.toHaveTextContent('Nothing was charged')
    expect(send).toHaveTextContent('The approval stays: a new try skips it.')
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
    confirm.focus()
    // Guarded, not disabled, so the focus stays on it.
    expect(confirm).not.toBeDisabled()
    expect(confirm).toHaveAttribute('aria-disabled', 'true')
    expect(document.activeElement).toBe(confirm)
    fireEvent.click(confirm)
    expect(onConfirmFee).not.toHaveBeenCalled()
  })

  it('should tell the confirmed most from the new one when they round alike', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [{ step: 'buy', state: 'waiting' }],
          confirmedMax: micro(1010),
          fee: { likely: micro(1000), max: micro(1040) },
          ethBalance: micro(21000)
        }}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
    // At four decimals both read "up to 0.0011".
    expect(screen.getByText('You confirmed').nextElementSibling).toHaveTextContent('up to 0.00101 ETH')
    expect(screen.getByText('Network fee now').nextElementSibling).toHaveTextContent('about 0.001 ETHup to 0.00104 · you have 0.021')
    // What the account has stays whole when the note breaks.
    expect(screen.getByText('Network fee now').nextElementSibling?.textContent).toContain('0.00104 · you\u00a0have\u00a00.021')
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
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toHaveAttribute('aria-disabled', 'true')
    rerender(<ShopEthereumSend state={short} onConfirmFee={noop} onClose={noop} />)
    expect(screen.queryByRole('button', { name: 'Buy ETH' })).toBeNull()
    rerender(<ShopEthereumSend state={{ ...short, ethBalance: micro(21000) }} onConfirmFee={noop} onBuyEth={onBuyEth} onClose={noop} />)
    expect(screen.queryByText('You need more ETH for the new fee.')).toBeNull()
  })

  it('should offer Check again in place of the new fee when the ETH was short and the balance couldn\'t be read since', () => {
    const onCheckAgain = vi.fn()
    const onConfirmFee = vi.fn()
    const short = {
      kind: 'fee-moved',
      steps: [{ step: 'buy', state: 'waiting' }],
      confirmedMax: micro(3800),
      fee: { likely: micro(1600), max: micro(5100) },
      ethBalance: micro(4000)
    } as const
    const { rerender } = render(<ShopEthereumSend state={short} onConfirmFee={onConfirmFee} onBuyEth={noop} ethOnItsWay onCheckAgain={onCheckAgain} onClose={noop} />)
    const warning = screen.getByText(/You need more ETH for the new fee\. We couldn't read your balance again, so if you just got some, check again\./).closest('[data-tone]') as HTMLElement
    expect(within(warning).getByRole('button', { name: 'View status' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm the new fee' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheckAgain).toHaveBeenCalledOnce()
    expect(onConfirmFee).not.toHaveBeenCalled()
    // While that read runs, the alert doesn't say it failed: Check again shows it is reading.
    rerender(<ShopEthereumSend state={short} onConfirmFee={onConfirmFee} onBuyEth={noop} ethOnItsWay onCheckAgain={onCheckAgain} busy onClose={noop} />)
    expect(screen.queryByText(/We couldn't read your balance again/)).toBeNull()
    expect(screen.getByText('You need more ETH for the new fee.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check again' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByRole('button', { name: 'Confirm the new fee' })).toBeNull()
    // Enough ETH as last read: the new fee can be confirmed, which reads the fee again anyway.
    rerender(<ShopEthereumSend state={{ ...short, ethBalance: micro(21000) }} onConfirmFee={onConfirmFee} onCheckAgain={onCheckAgain} onClose={noop} />)
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).not.toHaveAttribute('aria-disabled')
    // A token reported meanwhile can't go: no Check again either.
    rerender(<ShopEthereumSend state={short} onConfirmFee={onConfirmFee} onCheckAgain={onCheckAgain} reported onClose={noop} />)
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
  })

  it('should say over a new fee that another send of the account goes first, link it and read again, only when it can read again', () => {
    const onCheckAgain = vi.fn()
    const state = {
      kind: 'fee-moved',
      steps: [{ step: 'transfer', state: 'waiting' }],
      confirmedMax: micro(3800),
      fee: { likely: micro(1600), max: micro(5100) },
      ethBalance: micro(21000)
    } as const
    const { rerender } = render(
      <ShopEthereumSend purpose="transfer" state={state} waits txUrl="https://etherscan.io/tx/0xd" onConfirmFee={noop} onCheckAgain={onCheckAgain} onClose={noop} />
    )
    expect(screen.getByText("Another transaction from your account is on its way, so your transfer can't be sent yet. Check again once it ends.")).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View on Etherscan' })).toHaveAttribute('href', 'https://etherscan.io/tx/0xd')
    expect(screen.queryByRole('button', { name: 'Confirm the new fee' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheckAgain).toHaveBeenCalledOnce()
    // With no way to read again, the new fee stays to confirm, and nothing is linked.
    rerender(<ShopEthereumSend purpose="transfer" state={state} waits txUrl="https://etherscan.io/tx/0xd" onConfirmFee={noop} onClose={noop} />)
    expect(screen.queryByText(/Another transaction from your account/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'View on Etherscan' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toBeInTheDocument()
  })

  it('should show the exact price on the purchase complete, as the confirmation does', () => {
    render(
      <ShopEthereumSend
        state={{ kind: 'complete', item: { name: 'Pixel Cap', kind: 'Wearable' }, price: 120_005n * 10n ** 15n, steps: [{ step: 'buy', state: 'confirmed' }] }}
        onClose={noop}
      />
    )
    expect(screen.getByTestId('ethereum-complete-item')).toHaveTextContent('120.005')
  })

  it('should show the item with no price on the purchase complete when the price is not known', () => {
    render(<ShopEthereumSend state={{ kind: 'complete', item: { name: 'Pixel Cap', kind: 'Wearable' }, steps: [{ step: 'buy', state: 'confirmed' }] }} onClose={noop} />)
    expect(screen.getByTestId('ethereum-complete-item').textContent).toBe('Pixel CapWearable')
  })

  it('should put Continue shopping over My items on a phone', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)',
      addEventListener: () => {},
      removeEventListener: () => {}
    }))
    try {
      render(<ShopEthereumSend state={{ kind: 'complete', item: { name: 'Pixel Cap', kind: 'Wearable' }, steps: [{ step: 'buy', state: 'confirmed' }] }} onMyItems={noop} onClose={noop} />)
      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveAttribute('data-actions-layout', 'stack-on-phone')
      expect(within(dialog).getAllByRole('button').map((button) => button.textContent).filter(Boolean)).toEqual(['Continue shopping', 'My items'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("should draw a NAME as its card does, which has no picture of its own, on the confirmation and at the end", () => {
    const item = { name: 'nacho.dcl.eth', kind: 'NAME' }
    const steps = [{ step: 'buy', state: 'confirmed' }] as const
    const { unmount } = render(<ShopEthereumReview item={item} spender="the Marketplace" price={MANA} fee={{ likely: micro(1200), max: micro(3800) }} steps={['buy', 'take-record']} onConfirm={noop} onClose={noop} />)
    expect(screen.getByTestId('name-card-art').textContent).toBe('nachoDCL.ETH')
    unmount()
    render(<ShopEthereumSend state={{ kind: 'complete', item, steps }} onClose={noop} />)
    expect(screen.getByTestId('name-card-art').textContent).toBe('nachoDCL.ETH')
  })

  it.each([
    [['buy'], 'up to 0.0038', 'it'],
    [['approve', 'buy'], 'up to 0.0038 · Authorize MANA + Buy', 'both'],
    [['approve', 'buy', 'take-record'], 'up to 0.0038 ETH', 'them']
  ] as const)('should name the transactions of %j once, and say what confirming sends without naming a wallet', (steps, most, what) => {
    render(<ShopEthereumReview item={{ name: 'nacho.dcl.eth', kind: 'NAME' }} spender="the Marketplace" price={MANA} fee={{ likely: micro(1200), max: micro(3800) }} steps={steps} onConfirm={noop} onClose={noop} />)
    const review = screen.getByTestId('ethereum-review')
    expect(screen.getByText(/^up to/).textContent).toBe(most)
    expect(review).toHaveTextContent(`Confirming here sends ${what} from your email account.`)
    expect(review.textContent).not.toMatch(/wallet/i)
  })

  describe('when a used NAME was bought', () => {
    const bought = { kind: 'complete', item: { name: 'nacho.dcl.eth', kind: 'NAME' }, steps: [{ step: 'buy', state: 'confirmed' }] } as const
    const said = () => screen.getByTestId('ethereum-send').textContent

    it('should say that the account decides where it points once its ENS record was taken over', () => {
      render(<ShopEthereumSend state={bought} record="taken" recordStep={{ step: 'take-record', state: 'confirmed' }} onMyItems={noop} onClose={noop} />)
      expect(said()).toContain('nacho.dcl.eth is yours, and you decide where it points.')
      expect(said()).toContain('ENS record taken over')
      expect(screen.getByRole('button', { name: 'My items' })).toBeInTheDocument()
    })

    it.each([
      ['Take over ENS record', undefined, null],
      ['Try again', { step: 'take-record', state: 'waiting' } as const, null],
      ['Try again', { step: 'take-record', state: 'failed', fee: micro(200) } as const, 'ENS record not taken overfee spent · 0.0002 ETH'],
      ['Try again', { step: 'take-record', state: 'failed' } as const, 'On Ethereum the fee is paid even when a step fails.']
    ])('should leave it to do while another account has it: %s', (label, recordStep, spent) => {
      const onTakeRecord = vi.fn()
      render(<ShopEthereumSend state={bought} record="open" recordStep={recordStep} onTakeRecord={onTakeRecord} onMyItems={noop} onClose={noop} />)
      expect(said()).toContain('nacho.dcl.eth is yours.')
      expect(said()).toContain('Another account still decides where it points. Take over its ENS record to decide it yourself.')
      // A failed one cost its fee: its own row says how much, and only when that isn't known a line under it says that it did.
      if (spent) expect(said()).toContain(spent)
      const costUnknown = recordStep?.state === 'failed' && !('fee' in recordStep)
      expect(said()?.includes('On Ethereum the fee is paid even when a step fails.')).toBe(costUnknown)
      fireEvent.click(screen.getByRole('button', { name: label }))
      expect(onTakeRecord).toHaveBeenCalledOnce()
    })

    it.each([
      ['open', 'The NAME is still yours, but another account decides where it points.'],
      ['reading', "The ENS record wasn't taken over."]
    ] as const)('should say only what is left when the network turned it down, with the record %s', (record, lead) => {
      render(<ShopEthereumSend purpose="take-record" state={{ kind: 'failed', reason: 'reverted', steps: [{ step: 'take-record', state: 'failed', fee: micro(200) }] }} record={record} onClose={noop} />)
      expect(screen.getByRole('dialog', { name: "The ENS record wasn't taken over" })).toBeInTheDocument()
      expect(screen.getByText(lead)).toBeInTheDocument()
      if (record === 'open') expect(said()).not.toContain("wasn't taken over")
    })

    it('should offer to read again who has it when that is not known, and say nothing while it is read', () => {
      const onCheckRecord = vi.fn()
      const { rerender } = render(<ShopEthereumSend state={bought} record="unread" onTakeRecord={noop} onCheckRecord={onCheckRecord} onClose={noop} />)
      expect(said()).toContain("We couldn't check who decides where it points.")
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      expect(onCheckRecord).toHaveBeenCalledOnce()
      rerender(<ShopEthereumSend state={bought} record="reading" onTakeRecord={noop} onClose={noop} />)
      expect(said()).not.toMatch(/decides|check/)
      expect(screen.queryByRole('button', { name: 'Take over ENS record' })).toBeNull()
    })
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
    expect(screen.getByRole('status')).toHaveTextContent('Your purchase was successful! It shows in My Items in a few minutes.')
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
    // Without My items, the line doesn't point to it.
    expect(screen.getByRole('status')).toHaveTextContent(/^Your purchase was successful!$/)
    expect(screen.queryByRole('link', { name: 'View on Etherscan' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue shopping' })).toBeInTheDocument()
  })

  it('should show what a step cost exactly, however small', () => {
    render(
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'reverted',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(8) },
            { step: 'buy', state: 'failed', fee: micro(8) }
          ]
        }}
        onClose={noop}
      />
    )
    // 0.000008 ETH, not rounded up to 0.0001: a figure rounded up would read above what was paid.
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent('MANA authorizedfee paid · 0.000008 ETH')
    expect(send).toHaveTextContent('Buy turned downfee spent · 0.000008 ETH')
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

/** The states an email account meets on its way through a purchase on Ethereum. */
describe('a purchase on Ethereum that cannot go straight on', () => {
  const ADDRESS = '0x1111111111111111111111111111111111111111'
  const shortEth = funds({ eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: 0n } })
  const review = {
    item: { name: 'Parcel 1,2', kind: 'LAND' },
    spender: 'the Marketplace',
    price: 120n * MANA,
    fee: { likely: micro(1200), max: micro(3800) },
    steps: ['approve', 'buy'],
    onClose: noop
  } as const

  it('should say where to send ETH when the account is short and nothing sells it', async () => {
    const onRetry = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    render(<ShopEthereumChecks subject="This LAND" funds={shortEth} address={ADDRESS} onContinue={noop} onRetry={onRetry} onClose={noop} />)
    expect(screen.getByText(ADDRESS)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }))
    expect(writeText).toHaveBeenCalledWith(ADDRESS)
    expect(await screen.findByText('Address copied')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onRetry).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })

  it.each([
    ['MANA', funds({ mana: { needed: 120n * MANA, balance: 40n * MANA } })],
    ['MANA and ETH', funds({ mana: { needed: 120n * MANA, balance: 40n * MANA }, eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: 0n } })]
  ])('should name what to send when %s is short and nothing here sells it', (what, held) => {
    render(<ShopEthereumChecks subject="This LAND" funds={held} address={ADDRESS} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(screen.getByText(`Add ${what} to your account`)).toBeVisible()
    expect(screen.getByText(new RegExp(`Send ${what} on Ethereum to this address`))).toBeVisible()
  })

  it.each([
    ['the ETH covers the fee', funds(), undefined],
    ['the ETH could not be read', funds({ eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: null } }), undefined],
    ['the ETH was bought and is on its way', shortEth, { eth: true }]
  ] as const)('should not show the address when %s', (_when, held, onItsWay) => {
    render(
      <ShopEthereumChecks
        subject="This LAND"
        funds={held}
        address={ADDRESS}
        onBuyEth={noop}
        onItsWay={onItsWay}
        onContinue={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
    expect(screen.queryByText(ADDRESS)).not.toBeInTheDocument()
  })

  it('should keep the address as a second way when ETH can be bought here', () => {
    render(<ShopEthereumChecks subject="This LAND" funds={shortEth} address={ADDRESS} onBuyEth={noop} onContinue={noop} onRetry={noop} onClose={noop} />)
    expect(screen.getByRole('button', { name: 'Buy ETH' })).toBeVisible()
    expect(screen.getByText('Already have ETH?')).toBeVisible()
    expect(screen.getByText(ADDRESS)).toBeVisible()
    expect(screen.queryByText('Add ETH to your account')).not.toBeInTheDocument()
  })

  it('should offer the status, not another purchase, of what is on its way', () => {
    const onBuyEth = vi.fn()
    const short = funds({ mana: { needed: 120n * MANA, balance: 40n * MANA }, eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: 0n } })
    render(
      <ShopEthereumChecks subject="This LAND" funds={short} onBuyMana={noop} onBuyEth={onBuyEth} onItsWay={{ eth: true }} onContinue={noop} onRetry={noop} onClose={noop} />
    )
    expect(screen.getByRole('button', { name: 'Buy MANA' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Buy ETH' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View status' }))
    expect(onBuyEth).toHaveBeenCalledOnce()
  })

  it.each([
    ['history', 'Allow site data for this page, free up storage, or use another browser.'],
    ['changed', 'Close this and review it again.'],
    ['reported', "It can't be bought, sold or rented here."]
  ] as const)('should say what to do and offer no way to confirm when it is blocked by %s', (blocked, text) => {
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    render(<ShopEthereumReview {...review} quoted={1n} blocked={blocked} onConfirm={onConfirm} onClose={onClose} />)
    expect(screen.getByRole('alert')).toHaveTextContent(text)
    expect(screen.queryByRole('button', { name: /authorize|buy/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('should ask to accept a price that is not the one the page showed, and again when it moves again', () => {
    const onConfirm = vi.fn()
    const { rerender } = render(<ShopEthereumReview {...review} quoted={100n * MANA} onConfirm={onConfirm} />)
    const buy = () => screen.getByRole('button', { name: 'Authorize and buy' })
    expect(screen.getByRole('alert')).toHaveTextContent('It was 100 MANA and it is now 120 MANA.')
    expect(buy()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(buy())
    expect(onConfirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Buy at the new price' }))
    fireEvent.click(buy())
    expect(onConfirm).toHaveBeenCalledOnce()
    buy().focus()
    rerender(<ShopEthereumReview {...review} price={130n * MANA} quoted={100n * MANA} onConfirm={onConfirm} />)
    expect(screen.getByRole('checkbox', { name: 'Buy at the new price' })).not.toBeChecked()
    // It moved while the button had the focus: it stays there, and does nothing.
    expect(buy()).toHaveFocus()
    fireEvent.click(buy())
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should ask nothing when the price is the one the page showed', () => {
    render(<ShopEthereumReview {...review} quoted={120n * MANA} onConfirm={noop} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Authorize and buy' })).toBeEnabled()
  })

  it('should offer a new try only for a purchase Ethereum no longer knows', () => {
    const onTryAgain = vi.fn()
    const onCheckAgain = vi.fn()
    const { rerender } = render(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onTryAgain={onTryAgain} onCheckAgain={onCheckAgain} onClose={noop} />)
    const send = screen.getByTestId('ethereum-send')
    expect(send).toHaveTextContent("you can't be charged for both")
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onTryAgain).toHaveBeenCalledOnce()
    rerender(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onCheckAgain={onCheckAgain} onClose={noop} />)
    expect(send).toHaveTextContent('It can still go through')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheckAgain).toHaveBeenCalledOnce()
  })

  it('should show the Check again of one that may still go through busy while that read is under way', () => {
    const { rerender } = render(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onCheckAgain={noop} onClose={noop} />)
    expect(screen.getByRole('button', { name: 'Check again' })).not.toHaveAttribute('aria-busy', 'true')
    rerender(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onCheckAgain={noop} busy onClose={noop} />)
    expect(screen.getByRole('button', { name: 'Check again' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('It can still go through')
  })

  it("should say in the failed screen's one warning box, above the link, what a new try reads first, leaving the fee's note a line", () => {
    const state = { kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: micro(1600) }] } as const
    const { rerender } = render(
      <ShopEthereumSend purpose="transfer" state={state} txUrl="https://etherscan.io/tx/0x9" onRetry={noop} retryNote="We couldn't read this Estate's parcels. Try again." onClose={noop} />
    )
    const why = screen.getByText("We couldn't read this Estate's parcels. Try again.")
    expect(why.closest('[data-tone="warning"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-tone="warning"]')).toHaveLength(1)
    expect(why.compareDocumentPosition(screen.getByRole('link', { name: /Etherscan/ })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText('On Ethereum the fee is paid even when a step fails.').closest('[data-tone]')).toBeNull()
    // With no new try, no reason: it is about that try.
    rerender(<ShopEthereumSend purpose="transfer" state={state} txUrl="https://etherscan.io/tx/0x9" retryNote="We couldn't read this Estate's parcels. Try again." onClose={noop} />)
    expect(screen.queryByText(/We couldn't read this Estate's parcels/)).toBeNull()
  })

  it("should wait on a failed screen's Check again while it reads again whether the other send ended", () => {
    const onCheckAgain = vi.fn()
    const behind = { kind: 'failed', reason: 'rejected', cause: 'another-pending', steps: [{ step: 'record', state: 'confirmed', fee: micro(100) }, { step: 'transfer', state: 'waiting' }] } as const
    const { rerender } = render(<ShopEthereumSend purpose="transfer" state={behind} txUrl="https://etherscan.io/tx/0xe" waits onCheckAgain={onCheckAgain} onClose={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheckAgain).toHaveBeenCalledOnce()
    rerender(<ShopEthereumSend purpose="transfer" state={behind} txUrl="https://etherscan.io/tx/0xe" waits busy onCheckAgain={onCheckAgain} onClose={noop} />)
    const button = screen.getByRole('button', { name: 'Check again' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(button)
    expect(onCheckAgain).toHaveBeenCalledOnce()
    expect(screen.getByRole('link', { name: /View on Etherscan/ })).toHaveAttribute('href', 'https://etherscan.io/tx/0xe')
  })

  it('should say in a warning box that another transaction goes first when a failed transfer waits for it, unless its lead says so', () => {
    const WAIT = "Another transaction from your account is on its way, so a new try can't be sent yet. Check again once it ends."
    const reverted = { kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: micro(100) }] } as const
    const { rerender } = render(<ShopEthereumSend purpose="transfer" state={reverted} txUrl="https://etherscan.io/tx/0xe" waits onCheckAgain={noop} onClose={noop} />)
    expect(screen.getByText(WAIT).closest('[data-tone="warning"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    // Refused for that transaction: the lead already says it goes first.
    const behind = { kind: 'failed', reason: 'rejected', cause: 'another-pending', steps: [{ step: 'transfer', state: 'waiting' }] } as const
    rerender(<ShopEthereumSend purpose="transfer" state={behind} txUrl="https://etherscan.io/tx/0xe" waits onCheckAgain={noop} onClose={noop} />)
    expect(screen.getAllByText(/Another transaction from your account is on its way/)).toHaveLength(1)
    expect(screen.queryByText(WAIT)).toBeNull()
    // Waiting for nobody: a new try is offered, and nothing is said about another transaction.
    rerender(<ShopEthereumSend purpose="transfer" state={reverted} txUrl="https://etherscan.io/tx/0x9" onRetry={noop} onClose={noop} />)
    expect(screen.queryByText(WAIT)).toBeNull()
    // Read again with no other send known: Check again alone says nothing about another transaction.
    rerender(<ShopEthereumSend purpose="transfer" state={reverted} txUrl="https://etherscan.io/tx/0x9" onCheckAgain={noop} onClose={noop} />)
    expect(screen.queryByText(WAIT)).toBeNull()
    expect(screen.queryByText(/Another transaction from your account/)).toBeNull()
  })

  it('should say that an earlier transfer to someone else may still go through, not that it is on its way, when that is what a failed try or a new fee waits for', () => {
    const EARLIER =
      "An earlier transfer to someone else may still go through, so a new try can't be sent until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it."
    const reverted = { kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: micro(100) }] } as const
    const { rerender } = render(<ShopEthereumSend purpose="transfer" state={reverted} txUrl="https://etherscan.io/tx/0xe" waits="earlier-transfer" onCheckAgain={noop} onClose={noop} />)
    expect(screen.getByText(EARLIER).closest('[data-tone="warning"]')).not.toBeNull()
    expect(screen.queryByText(/on its way|once it ends/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
    const moved = { kind: 'fee-moved', steps: [{ step: 'transfer', state: 'waiting' }], confirmedMax: micro(3800), fee: { likely: micro(1600), max: micro(5100) }, ethBalance: micro(21000) } as const
    rerender(<ShopEthereumSend purpose="transfer" state={moved} txUrl="https://etherscan.io/tx/0xd" waits="earlier-transfer" onConfirmFee={noop} onCheckAgain={noop} onClose={noop} />)
    expect(
      screen.getByText(
        "An earlier transfer to someone else may still go through, so your transfer can't be sent until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it."
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/on its way|once it ends/)).toBeNull()
  })

  it('should say in a warning box what a new try of a lost transfer reads first, and wait on Try again while it is read', () => {
    const onTryAgain = vi.fn()
    const { rerender } = render(
      <ShopEthereumSend purpose="transfer" state={{ kind: 'unconfirmed' }} onTryAgain={onTryAgain} retryNote="We couldn't read this Estate's parcels." onClose={noop} />
    )
    // In the warning box, as what stops the new fee's screen is.
    expect(screen.getByText("We couldn't read this Estate's parcels.").closest('[data-tone="warning"]')).not.toBeNull()
    rerender(<ShopEthereumSend purpose="transfer" state={{ kind: 'unconfirmed' }} onTryAgain={onTryAgain} busy onClose={noop} />)
    const button = screen.getByRole('button', { name: 'Try again' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(button)
    expect(onTryAgain).not.toHaveBeenCalled()
    // With no new try, no note: it is about that try.
    rerender(<ShopEthereumSend purpose="transfer" state={{ kind: 'unconfirmed' }} retryNote="We couldn't read this Estate's parcels." onClose={noop} />)
    expect(screen.queryByText("We couldn't read this Estate's parcels.")).toBeNull()
  })

  it("should say why no new try can go, in the warning box, and offer only Done, on a failed transfer and a lost one", () => {
    const why = 'This Estate has no parcels, so there is no land to transfer.'
    const failed = { kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: micro(1600) }] } as const
    const { rerender } = render(<ShopEthereumSend purpose="transfer" state={failed} txUrl="https://etherscan.io/tx/0x9" whyNoNewTry={why} onClose={noop} />)
    expect(screen.getByText(why).closest('[data-tone="warning"]')).not.toBeNull()
    // Besides the title bar's close.
    expect(screen.getAllByRole('button').flatMap((button) => (button.textContent ? [button.textContent] : []))).toEqual(['Done'])
    rerender(<ShopEthereumSend purpose="transfer" state={{ kind: 'unconfirmed' }} txUrl="https://etherscan.io/tx/0x9" whyNoNewTry={why} onClose={noop} />)
    // It still says the network lost it, not that it can still go through.
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent("Ethereum doesn't have your transfer anymore, so it probably won't go through.")
    expect(screen.getByTestId('ethereum-send')).not.toHaveTextContent('It can still go through')
    expect(screen.getByText(why).closest('[data-tone="warning"]')).not.toBeNull()
    // Besides the title bar's close.
    expect(screen.getAllByRole('button').flatMap((button) => (button.textContent ? [button.textContent] : []))).toEqual(['Done'])
  })

  it('should wait on a failed transfer\'s Try again while what a new try reads first is read', () => {
    const onRetry = vi.fn()
    const failed = { kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: micro(1600) }] } as const
    const { rerender } = render(<ShopEthereumSend purpose="transfer" state={failed} onRetry={onRetry} busy onClose={noop} />)
    const button = screen.getByRole('button', { name: 'Try again' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(button)
    expect(onRetry).not.toHaveBeenCalled()
    rerender(<ShopEthereumSend purpose="transfer" state={failed} onRetry={onRetry} onClose={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it.each([
    ['a refusal', 'cannot-receive', "The contract at that address can't receive this, so nothing more was sent."],
    ['no reason', undefined, 'Nothing more was sent.'],
  ] as const)('should say nothing more was sent, read again after a step was turned down, with %s', (_, cause, says) => {
    const state = {
      kind: 'failed',
      reason: 'rejected',
      ...(cause ? { cause } : {}),
      steps: [
        { step: 'record', state: 'confirmed', fee: micro(900) },
        { step: 'transfer', state: 'failed', fee: micro(1600) }
      ]
    } as const
    render(<ShopEthereumSend purpose="transfer" state={state} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent(says)
    expect(screen.getByRole('status')).not.toHaveTextContent('the transfer wasn')
  })

  it("should say nothing more was sent, with an earlier transfer still out, read again after a step was turned down", () => {
    const state = {
      kind: 'failed',
      reason: 'rejected',
      cause: 'cannot-receive',
      steps: [
        { step: 'record', state: 'confirmed', fee: micro(900) },
        { step: 'transfer', state: 'failed', fee: micro(1600) }
      ]
    } as const
    render(<ShopEthereumSend purpose="transfer" state={state} stillOut={['0xabc']} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent("The contract at that address can't receive this, so nothing more was sent. What you sent before to 0xabc can still go through.")
  })

  it('should offer to dismiss a purchase Ethereum no longer knows when nothing is on sale to try again', () => {
    const onDismiss = vi.fn()
    const { rerender } = render(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onDismiss={onDismiss} onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent('There is nothing on sale here to try again with.')
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalledOnce()
    // What is on sale couldn't be read: it says so, and offers both.
    const onCheckAgain = vi.fn()
    rerender(<ShopEthereumSend state={{ kind: 'unconfirmed' }} onDismiss={onDismiss} onCheckAgain={onCheckAgain} onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent("We couldn't read what is on sale here now")
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onCheckAgain).toHaveBeenCalledOnce()
  })

  it("should offer to dismiss a rental Ethereum no longer knows in a rental's words", () => {
    const { rerender } = render(<ShopEthereumSend purpose="rent" state={{ kind: 'unconfirmed' }} onDismiss={noop} onCheckAgain={noop} onClose={noop} />)
    const said = screen.getByTestId('ethereum-send')
    expect(said).toHaveTextContent("Ethereum doesn't have your rental anymore, so it probably won't go through. Check again, or stop showing this rental.")
    expect(said).not.toHaveTextContent(/purchase|on sale/)
    rerender(<ShopEthereumSend purpose="rent" state={{ kind: 'unconfirmed' }} onDismiss={noop} onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent("Ethereum doesn't have your rental anymore, so it probably won't go through. You can stop showing this rental.")
  })

  it.each([
    ['its listing changed', { changed: true }, 'This listing changed'],
    ['it was reported as stolen', { reported: true }, 'This item was reported as stolen']
  ])('should not confirm a new fee once %s', (_, over, title) => {
    const onConfirmFee = vi.fn()
    render(
      <ShopEthereumSend
        {...over}
        state={{ kind: 'fee-moved', steps: [{ step: 'buy', state: 'waiting' }], confirmedMax: micro(3800), fee: { likely: micro(4000), max: micro(6000) }, ethBalance: micro(21000) }}
        onConfirmFee={onConfirmFee}
        onClose={noop}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent(title)
    expect(screen.getByRole('button', { name: 'Confirm the new fee' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm the new fee' }))
    expect(onConfirmFee).not.toHaveBeenCalled()
  })
})
