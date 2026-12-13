import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { ShopCatalogueCreditsAmount, ShopCatalogueManaAmount } from '../../apps/shop/ShopCataloguePrice'
import { ShopCreditMark } from '../../apps/shop/ShopCreditMark'
import { ShopManaMark } from '../../apps/shop/ShopManaMark'
import type { ManaWei } from '../../../shop/model/money'
import { ManaAmount } from '../ManaAmount/ManaAmount'
import { NavBar } from '../NavBar/NavBar'
import { PaymentOption } from '../PaymentOption/PaymentOption'
import { ShopCard } from '../ShopCard/ShopCard'
import { CurrencyTip, CurrencyTips, currencyTipLabel } from './CurrencyTip'

const ONE_MANA = 10n ** 18n as ManaWei

async function hoverTip(mark: Element) {
  const user = userEvent.setup()
  await user.hover(mark)
  return screen.queryAllByRole('tooltip').map((tip) => tip.textContent)
}

describe('when a currency mark is named on hover', () => {
  describe('and the mark is a Credits one', () => {
    it('should say "Credits" with its capital C', () => {
      expect(currencyTipLabel('credits')).toBe('Credits')
    })
  })

  describe('and the mark is a MANA one', () => {
    it('should name the network its art shows when nothing else is known', () => {
      expect(currencyTipLabel({ network: 'ethereum' })).toBe('MANA on Ethereum')
      expect(currencyTipLabel({ network: 'polygon' })).toBe('MANA on Polygon')
      expect(currencyTipLabel({ network: 'matic' })).toBe('MANA on Polygon')
      expect(currencyTipLabel({ network: undefined })).toBe('MANA on Ethereum')
    })

    it("should name the host's chain for that network, so a test build reads Sepolia and Polygon Amoy", () => {
      const test = { ethereum: 11155111, polygon: 80002 }
      expect(currencyTipLabel({ network: 'ethereum' }, test)).toBe('MANA on Sepolia')
      expect(currencyTipLabel({ network: 'polygon' }, test)).toBe('MANA on Polygon Amoy')
    })

    it("should name the mark's own chain over the host's", () => {
      expect(currencyTipLabel({ network: 'polygon', chainId: 137 }, { polygon: 80002 })).toBe('MANA on Polygon')
      expect(currencyTipLabel({ network: 'ethereum', chainId: 11155111 }, { ethereum: 1 })).toBe('MANA on Sepolia')
    })

    it("should fall back to the art's network for a chain it does not know", () => {
      expect(currencyTipLabel({ network: 'polygon', chainId: 999 })).toBe('MANA on Polygon')
    })
  })
})

describe('when a host has not turned the tips on', () => {
  it('should draw no tip on hover, as in the Explorer HUD', async () => {
    const { container } = render(<ShopManaMark network="polygon" />)
    expect(await hoverTip(container.querySelector('svg')!)).toEqual([])
  })

  it('should keep the exact amount in the whole amount title, as before', () => {
    render(<ShopCatalogueCreditsAmount credits={1250} testId="credits" />)
    expect(screen.getByTestId('credits').getAttribute('title')).toBe('1,250 Credits')
  })
})

describe('when a host turns the tips on', () => {
  it('should name a MANA mark on hover and describe it, with the mark still hidden from assistive technology', async () => {
    const { container } = render(
      <CurrencyTips chains={{ ethereum: 1, polygon: 137 }}>
        <ShopManaMark network="polygon" />
      </CurrencyTips>
    )
    const mark = container.querySelector('svg')!
    expect(await hoverTip(mark)).toEqual(['MANA on Polygon'])
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(mark.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id)
  })

  it('should name a Credits mark on hover', async () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCreditMark />
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['Credits'])
  })

  it("should name the host's test chain for a mark that knows only its network", async () => {
    const { container } = render(
      <CurrencyTips chains={{ ethereum: 11155111, polygon: 80002 }}>
        <ShopManaMark network="ethereum" />
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['MANA on Sepolia'])
  })

  it("should name a mark's own chain over the host's, as the payment buttons pass it", async () => {
    const { container } = render(
      <CurrencyTips chains={{ polygon: 137 }}>
        <ShopManaMark network="polygon" chainId={80002} />
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['MANA on Polygon Amoy'])
  })

  it("should move a MANA amount's title to its figure", () => {
    render(
      <CurrencyTips>
        <ShopCatalogueManaAmount wei={ONE_MANA} testId="mana" />
      </CurrencyTips>
    )
    expect(screen.getByTestId('mana').hasAttribute('title')).toBe(false)
    expect(screen.getByText('1').getAttribute('title')).toBe('1 MANA')
  })

  it('should add no wrapper around the mark, so the amount keeps its box', () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCatalogueManaAmount wei={ONE_MANA} testId="mana" />
      </CurrencyTips>
    )
    const amount = screen.getByTestId('mana')
    expect(amount.firstElementChild?.tagName.toLowerCase()).toBe('svg')
    expect(container.firstElementChild).toBe(amount)
  })

  it('should move the exact amount title to the figure, so the mark shows only its own tip', async () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCatalogueCreditsAmount credits={1250} testId="credits" />
      </CurrencyTips>
    )
    const amount = screen.getByTestId('credits')
    expect(amount.hasAttribute('title')).toBe(false)
    expect(screen.getByText('1.25K').getAttribute('title')).toBe('1,250 Credits')
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['Credits'])
  })

  it("should keep the amount's own name for assistive technology", () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCatalogueManaAmount wei={ONE_MANA} testId="mana" />
        <ManaAmount amount="12" network="polygon" />
      </CurrencyTips>
    )
    expect(screen.getByTestId('mana').textContent).toBe('1 MANA')
    expect(container.querySelector('span[data-network="polygon"]')?.textContent).toBe('12 MANA')
  })

  it("should move ManaAmount's title to its figure", () => {
    const { container } = render(
      <CurrencyTips>
        <ManaAmount amount="12" network="polygon" title="12 MANA on Polygon" />
      </CurrencyTips>
    )
    const root = container.firstElementChild!
    expect(root.hasAttribute('title')).toBe(false)
    expect(screen.getByText('12').getAttribute('title')).toBe('12 MANA on Polygon')
  })

  it("should pass a ManaAmount's chain to its mark", async () => {
    const { container } = render(
      <CurrencyTips chains={{ polygon: 137 }}>
        <ManaAmount amount="12" network="polygon" chainId={80002} />
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['MANA on Polygon Amoy'])
  })

  it('should name the marks a caller draws itself', async () => {
    const { container } = render(
      <CurrencyTips>
        <CurrencyTip currency="credits">{(ref) => <img ref={ref} alt="" aria-hidden="true" />}</CurrencyTip>
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('img')!)).toEqual(['Credits'])
  })

  it("should name a payment option's marks", async () => {
    const { container } = render(
      <CurrencyTips>
        <PaymentOption
          name="pay"
          value="mana"
          currency="mana"
          label="MANA"
          balanceLabel="Balance"
          balance="40"
          price="12"
          checked={false}
          onSelect={() => {}}
        />
      </CurrencyTips>
    )
    // The radio's own check is an svg too: only the three currency marks (the option's, the balance's, the price's)
    // name anything.
    const names: (string | null)[] = []
    for (const mark of container.querySelectorAll('svg')) {
      const user = userEvent.setup()
      await user.hover(mark)
      names.push(...screen.queryAllByRole('tooltip').map((tip) => tip.textContent))
      await user.unhover(mark)
    }
    expect(names).toEqual(['MANA on Ethereum', 'MANA on Ethereum', 'MANA on Ethereum'])
  })

  it("should name the navbar's balances", async () => {
    const { container } = render(
      <CurrencyTips>
        <NavBar
          sections={[{ label: 'Shop', href: '/shop' }]}
          account={{ address: '0x0000000000000000000000000000000000000001', name: 'Guest' }}
          balances={{ credits: 10, mana: 2, polygonMana: 3 }}
        />
      </CurrencyTips>
    )
    const balances = [...container.querySelectorAll('[data-balance]')]
    const names: (string | null)[] = []
    for (const balance of balances) {
      const user = userEvent.setup()
      const mark = balance.querySelector('svg')!
      await user.hover(mark)
      names.push(screen.getByRole('tooltip').textContent)
      await user.unhover(mark)
    }
    expect(names).toEqual(['Credits', 'MANA on Ethereum', 'MANA on Polygon'])
  })
})

describe('when a tip is open', () => {
  it('should close on Escape and open again on the next entry of the pointer', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <CurrencyTips>
        <ShopCreditMark />
      </CurrencyTips>
    )
    const mark = container.querySelector('svg')!
    await user.hover(mark)
    expect(screen.getAllByRole('tooltip')).toHaveLength(1)
    await user.keyboard('{Escape}')
    expect(screen.queryAllByRole('tooltip')).toEqual([])
    await user.unhover(mark)
    await user.hover(mark)
    expect(screen.getAllByRole('tooltip').map((tip) => tip.textContent)).toEqual(['Credits'])
  })

  it('should close when the pointer leaves the mark', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <CurrencyTips>
        <ShopCreditMark />
      </CurrencyTips>
    )
    const mark = container.querySelector('svg')!
    await user.hover(mark)
    await user.unhover(mark)
    expect(screen.queryAllByRole('tooltip')).toEqual([])
  })
})

describe('when focus reaches a mark', () => {
  it('should not open its tip: the mark listens to the pointer only, so Chromium adds no tab stop for it', () => {
    const { container } = render(
      <CurrencyTips>
        <ShopManaMark network="polygon" />
      </CurrencyTips>
    )
    fireEvent.focusIn(container.querySelector('svg')!)
    expect(screen.queryAllByRole('tooltip')).toEqual([])
  })
})

describe('when a currency mark sits on an item card', () => {
  it('should draw no tip, even under a host that turned them on', async () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCard
          name="Hat"
          rarity="common"
          price={<ShopCatalogueCreditsAmount credits={100} testId="card-price" />}
        />
      </CurrencyTips>
    )
    const mark = container.querySelector('[data-testid="card-price"] svg')!
    expect(await hoverTip(mark)).toEqual([])
    expect(screen.getByTestId('card-price').getAttribute('title')).toBe('100 Credits')
  })

  it("should leave the host's tips on beside the card", async () => {
    const { container } = render(
      <CurrencyTips>
        <ShopCard name="Hat" rarity="common" price={<ShopCreditMark />} />
        <span data-testid="outside">
          <ShopCreditMark />
        </span>
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('[data-testid="outside"] svg')!)).toEqual(['Credits'])
  })
})

describe('when a provider is nested', () => {
  it("should keep the outer one's chains unless it gives its own", async () => {
    const { container } = render(
      <CurrencyTips chains={{ polygon: 80002 }}>
        <CurrencyTips>
          <ShopManaMark network="polygon" />
        </CurrencyTips>
      </CurrencyTips>
    )
    expect(await hoverTip(container.querySelector('svg')!)).toEqual(['MANA on Polygon Amoy'])
  })
})
