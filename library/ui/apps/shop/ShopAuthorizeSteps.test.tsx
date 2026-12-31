import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { ShopAuthorizeSteps, type ShopPermission } from './ShopAuthorizeSteps'

type Props = ComponentProps<typeof ShopAuthorizeSteps>

afterEach(cleanup)

const contract = { name: 'Decentraland Marketplace', href: 'https://example.com/address/0x1' }
const mana: ShopPermission = { of: 'mana', network: 'ethereum', for: 'purchase', total: '3,500', contract, chain: 'Ethereum', networkFee: true }
const collection: ShopPermission = { of: 'collection', contract, chain: 'Polygon' }
const buying = { label: "Your purchase's steps", action: 'Buy', settingsHref: '/shop/settings' }
const authorize = (permission: ShopPermission, over: Partial<Props> = {}) => ({ ...buying, at: 'authorize', permission, ...over }) as Props
const buy = (over: Partial<Props> = {}) =>
  ({ ...buying, at: 'action', title: 'Buy Parcel 12,-4', lead: 'MANA authorized. Now confirm the purchase in your wallet: Parcel 12,-4 for 3,500 MANA.', unless: 'buy', ...over }) as Props

const current = () =>
  within(screen.getByRole('list', { name: "Your purchase's steps" }))
    .getAllByRole('listitem')
    .find((row) => row.getAttribute('aria-current') === 'step')

describe('when a permission is still missing', () => {
  it('should say that a purchase asks for its own MANA alone, and what it costs', () => {
    render(<ShopAuthorizeSteps {...authorize(mana)} />)
    const step = screen.getByRole('group', { name: 'Authorize MANA' })
    expect(current()).toHaveTextContent('1Authorize')
    expect(step).toHaveTextContent('First, authorize the Decentraland Marketplace on Ethereum to use your MANA for this purchase. No MANA is charged now: you only pay the network fee.')
    expect(screen.getByRole('link', { name: 'Decentraland Marketplace (opens in a new tab)' })).toHaveAttribute('href', contract.href)
    expect(screen.getByRole('status')).toHaveTextContent('Only what this purchase needsUp to 3,500 MANA. You can change it anytime in Settings.')
    expect(screen.getByRole('status').querySelector('[data-network]')).toHaveAttribute('data-network', 'ethereum')
  })

  it('should say what this purchase takes, and that later ones are covered too', () => {
    const purchases: ShopPermission = { ...mana, for: 'purchases', network: 'polygon', total: '12', chain: 'Polygon', networkFee: false }
    const { rerender } = render(<ShopAuthorizeSteps {...authorize(purchases)} />)
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toHaveTextContent('First, authorize the Decentraland Marketplace on Polygon to use your MANA when you buy. No MANA is charged now.')
    expect(screen.getByRole('status')).toHaveTextContent('Only the first time for this contractThis purchase takes 12 MANA. It stays authorized for later purchases too, until you turn it off in Settings.')
    expect(screen.getByRole('status').querySelector('[data-network]')).toHaveAttribute('data-network', 'polygon')
    rerender(<ShopAuthorizeSteps {...authorize(purchases, { settingsHref: null })} />)
    expect(screen.getByRole('status')).toHaveTextContent("It stays authorized for later purchases too. You can't turn it off from the Shop yet.")
  })

  it('should say what it covers without a box beside a warning, which has the only one', () => {
    const { rerender } = render(<ShopAuthorizeSteps {...authorize(mana, { plain: true })} />)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toHaveTextContent('Only what this purchase needs. Up to 3,500 MANA. You can change it anytime in Settings.')
    rerender(<ShopAuthorizeSteps {...authorize({ ...mana, for: 'purchases' }, { plain: true })} />)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toHaveTextContent('It stays authorized for later purchases too, until you turn it off in Settings.')
  })

  it('should count the contracts of a purchase that needs more than one', () => {
    const { rerender } = render(<ShopAuthorizeSteps {...authorize({ ...mana, for: 'purchases', count: { number: 2, total: 2 } })} />)
    expect(screen.getByRole('group', { name: 'Authorize MANA (2 of 2)' })).toBeTruthy()
    rerender(<ShopAuthorizeSteps {...authorize({ ...mana, for: 'purchases', count: { number: 1, total: 1 } })} />)
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toBeTruthy()
  })

  it("should say that a collection's covers every item of it, until it is turned off", () => {
    render(<ShopAuthorizeSteps {...authorize(collection)} />)
    const step = screen.getByRole('group', { name: 'Authorize the sale' })
    expect(step).toHaveTextContent('First, authorize the Decentraland Marketplace on Polygon to transfer your items of this collection when you sell them.')
    expect(screen.getByRole('status')).toHaveTextContent('Only the first time for this collectionIt covers every item of this collection in your account, until you turn it off in Settings. Any other listings you still have in this collection can be bought again at their prices.')
    expect(screen.getByRole('link', { name: 'Settings (opens in a new tab)' })).toHaveAttribute('href', '/shop/settings')
    expect(step).not.toHaveTextContent('MANA')
    expect(step).not.toHaveTextContent('fee')
  })

  it.each([
    ['parcel', 'to transfer your parcels when you sell them.', 'Only the first time for your parcelsIt covers every parcel in your account, until you turn it off in Settings. Any other parcel listings you still have can be bought again at their prices.'],
    ['estate', 'to transfer your Estates when you sell them.', 'Only the first time for your EstatesIt covers every Estate in your account, until you turn it off in Settings. Any other Estate listings you still have can be bought again at their prices.'],
    ['name', 'to transfer your NAMEs when you sell them.', 'Only the first time for your NAMEsIt covers every NAME in your account, until you turn it off in Settings. Any other NAME listings you still have can be bought again at their prices.']
  ] as const)('should name what it sells, not a collection, for a %s', (sells, lead, covers) => {
    render(<ShopAuthorizeSteps {...authorize({ ...collection, sells })} />)
    expect(screen.getByRole('group', { name: 'Authorize the sale' })).toHaveTextContent(lead)
    expect(screen.getByRole('status')).toHaveTextContent(covers)
    expect(screen.getByRole('group')).not.toHaveTextContent('collection')
  })

  it("should name the item that isn't sold yet, when no screen before it did", () => {
    render(<ShopAuthorizeSteps {...authorize({ ...collection, item: <strong>Neon Visor</strong>, chain: 'Ethereum', networkFee: true })} />)
    expect(screen.getByRole('group')).toHaveTextContent("when you sell them. Neon Visor isn't sold yet: you only pay the network fee.")
  })

  it("should say that a collection's has a network fee where it has one, and that nothing is sold yet", () => {
    render(<ShopAuthorizeSteps {...authorize({ ...collection, chain: 'Ethereum', networkFee: true })} />)
    expect(screen.getByRole('group', { name: 'Authorize the sale' })).toHaveTextContent(
      'First, authorize the Decentraland Marketplace on Ethereum to transfer your items of this collection when you sell them. Nothing is sold yet: you only pay the network fee.'
    )
  })
})

describe('when the account has no way to turn a permission off yet', () => {
  const NOT_YET = "You can't turn it off from the Shop yet."

  it.each([
    ['parcel', `It covers every parcel in your account, now and later. ${NOT_YET} Any other parcel listings you still have can be bought again at their prices.`],
    [undefined, `It covers every item of this collection in your account, now and later. ${NOT_YET} Any other listings you still have in this collection can be bought again at their prices.`]
  ] as const)('should say so of what a sale authorizes, with no link to Settings (%s)', (sells, covers) => {
    render(<ShopAuthorizeSteps {...authorize({ ...collection, sells }, { settingsHref: null })} />)
    expect(screen.getByRole('status')).toHaveTextContent(covers)
    expect(screen.queryByText(/Settings/)).toBeNull()
  })

  it.each([
    ['parcel', 'your parcels', 'every parcel', 'Any other parcel rental listings'],
    ['estate', 'your Estates', 'every Estate', 'Any other Estate rental listings']
  ] as const)('should say what renting out authorizes (%s)', (rents, all, every, other) => {
    render(<ShopAuthorizeSteps {...authorize({ of: 'rentals', rents, contract, chain: 'Ethereum', networkFee: true }, { settingsHref: null })} />)
    const step = screen.getByRole('group', { name: 'Authorize the rental' })
    expect(step).toHaveTextContent(`on Ethereum to transfer ${all} when you rent them out. Nothing is rented yet: you only pay the network fee.`)
    expect(screen.getByRole('status')).toHaveTextContent(
      `Only the first time for ${all}It covers ${every} in your account, now and later. ${NOT_YET} ${other} you still have can be rented again at their prices.`
    )
  })

  it('should say so on the second step', () => {
    render(<ShopAuthorizeSteps {...buy({ settingsHref: null })} />)
    expect(screen.getByRole('status')).toHaveTextContent(`It stays authorized even if you don't buy. ${NOT_YET}`)
    expect(screen.queryByText(/Settings/)).toBeNull()
  })
})

describe('when one press takes both steps', () => {
  it('should go on by itself, saying what the wallet waits for and keeping the focus', () => {
    const { rerender } = render(<ShopAuthorizeSteps {...authorize(mana, { busy: 'Authorize 3,500 MANA in your wallet.' })} />)
    const said = screen.getByRole('status')
    expect(said).toHaveTextContent(/^Authorize 3,500 MANA in your wallet\.$/)
    expect(screen.getByRole('group', { name: 'Authorize MANA' })).toHaveFocus()
    screen.getByRole('link', { name: /^Decentraland Marketplace/ }).focus()
    rerender(<ShopAuthorizeSteps {...buy({ busy: 'Confirm the purchase in your wallet.' })} />)
    expect(current()).toHaveTextContent('2Buy')
    // The same region, so the new text is read out.
    expect(screen.getByRole('status')).toBe(said)
    expect(said).toHaveTextContent(/^Confirm the purchase in your wallet\.$/)
    expect(screen.getByRole('group', { name: 'Buy Parcel 12,-4' })).toHaveFocus()
  })

  it('should wait for nothing while there is nothing to say', () => {
    render(<ShopAuthorizeSteps {...buy({ busy: null })} />)
    expect(screen.getByRole('status')).toHaveTextContent(/^It stays authorized even if/)
  })
})

describe('when the action stops after its permission was given', () => {
  it('should stay on the second step, with what went wrong and that the authorization stays', () => {
    const { rerender } = render(<ShopAuthorizeSteps {...buy({ busy: 'Confirm the purchase in your wallet.' })} />)
    rerender(<ShopAuthorizeSteps {...buy({ status: <p role="alert">You declined.</p> })} />)
    expect(current()).toHaveTextContent('2Buy')
    expect(screen.getByText('MANA authorized. Now confirm the purchase in your wallet: Parcel 12,-4 for 3,500 MANA.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent("It stays authorized even if you don't buy. You can change it anytime in Settings.")
    expect(screen.getByRole('alert')).toHaveTextContent('You declined.')
  })
})
