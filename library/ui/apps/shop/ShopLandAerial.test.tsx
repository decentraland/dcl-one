import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ShopLandAerial, outlineSegments, type ShopLandAerialShot } from './ShopLandAerial'
import { ShopLandCard } from './ShopPropertyCards'

const shot: ShopLandAerialShot = {
  width: 10,
  height: 4,
  tiles: [
    { key: '7/1,1', url: '/t/a.jpg', left: -1, top: -0.5, size: 5 },
    { key: '7/2,1', url: '/t/b.jpg', left: 4, top: -0.5, size: 5 }
  ],
  parcels: [
    { left: 4, top: 1.5 },
    { left: 5, top: 1.5 }
  ]
}

/** The shot inside an `<article>`, as a card puts it. */
function renderInCard(props: Partial<Parameters<typeof ShopLandAerial>[0]> = {}) {
  const view = render(
    <article data-testid="card">
      <a href="/land">LAND</a>
      <ShopLandAerial shot={shot} {...props} />
    </article>
  )
  const card = view.getByTestId('card')
  const layer = () => card.querySelector('[data-state]') as HTMLElement
  const tiles = () => [...card.querySelectorAll('img')]
  const loadAll = () => act(() => tiles().forEach((img) => fireEvent.load(img)))
  return { ...view, card, layer, tiles, loadAll }
}

// jsdom has no 2D canvas: unless a test gives one, the pixels cannot be read
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => vi.restoreAllMocks())

describe('outlineSegments', () => {
  it('draws only the sides the cells do not share', () => {
    const one = outlineSegments([{ left: 2, top: 3 }])
    expect(one.match(/M/g)).toHaveLength(4)
    // an L of three cells has a perimeter of 8 sides
    const ell = outlineSegments([
      { left: 0, top: 0 },
      { left: 0, top: 1 },
      { left: 1, top: 1 }
    ])
    expect(ell.match(/M/g)).toHaveLength(8)
    expect(ell).not.toContain('M0 1h1')
  })
})

describe('ShopLandAerial', () => {
  it('loads nothing until the card is hovered, then fades the shot in once every tile has loaded', () => {
    const { card, layer, tiles, loadAll } = renderInCard()
    expect(tiles()).toHaveLength(0)
    expect(layer().dataset.active).toBeUndefined()

    fireEvent.pointerEnter(card)
    expect(tiles().map((img) => img.getAttribute('src'))).toEqual(['/t/a.jpg', '/t/b.jpg'])
    // placed in the shot's own parcels: a 5-parcel tile 1 parcel left of a 10 × 4 shot
    expect(tiles()[0]!.style.left).toBe('-10%')
    expect(tiles()[0]!.style.width).toBe('50%')
    expect(tiles()[0]!.style.height).toBe('125%')
    expect(layer().dataset.active).toBeUndefined()

    loadAll()
    expect(layer().dataset.state).toBe('ready')
    expect(layer().dataset.active).toBe('true')
    expect(card.querySelector('svg path')?.getAttribute('d')).toBe(outlineSegments(shot.parcels))

    fireEvent.pointerLeave(card)
    expect(layer().dataset.active).toBeUndefined()
    // kept loaded: the next hover shows it at once
    fireEvent.pointerEnter(card)
    expect(layer().dataset.active).toBe('true')
  })

  it('follows keyboard focus on the card too', async () => {
    const { card, layer, loadAll, getByText } = renderInCard()
    act(() => getByText('LAND').focus())
    loadAll()
    expect(layer().dataset.active).toBe('true')
    act(() => getByText('LAND').blur())
    await act(async () => {})
    expect(layer().dataset.active).toBeUndefined()
    expect(card).toBeTruthy()
  })

  it('never shows a shot that comes out mostly black, and drops its tiles', () => {
    const black = { data: new Uint8ClampedArray(4 * 64).fill(0) }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => black)
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1024)
    const { card, layer, tiles, loadAll } = renderInCard()
    fireEvent.pointerEnter(card)
    loadAll()
    expect(layer().dataset.state).toBe('dark')
    expect(layer().dataset.active).toBeUndefined()
    expect(tiles()).toHaveLength(0)
  })

  it('shows a shot whose pixels it cannot read, and a failed tile does not hold it back', () => {
    const { card, layer, tiles } = renderInCard()
    fireEvent.pointerEnter(card)
    act(() => {
      fireEvent.load(tiles()[0]!)
      fireEvent.error(tiles()[1]!)
    })
    expect(layer().dataset.state).toBe('ready')
  })

  it('writes the coordinates and a call to buy when asked', () => {
    const { getByText } = renderInCard({ label: '-37, -108', buy: true })
    expect(getByText('-37, -108')).toBeTruthy()
    expect(getByText('Buy')).toBeTruthy()
  })
})

describe('ShopLandCard aerial', () => {
  const base = { name: 'Plaza corner', href: '/shop/token/0xland/1', linkLabel: 'Plaza corner, 10,20', network: 'ethereum' as const, image: '/map.png' }

  it('puts the drone shot over the map, with the coordinates and a call to buy for LAND on sale', () => {
    const { getByTestId, getByText } = render(<ShopLandCard {...base} sale="500" aerial={shot} aerialLabel="10, 20" />)
    const card = getByTestId('land-card')
    expect(card.querySelector('[data-state]')).not.toBeNull()
    expect(getByText('10, 20')).toBeTruthy()
    expect(getByText('Buy')).toBeTruthy()
  })

  it("leaves the rental label's corner free, and has no call to buy for LAND not on sale", () => {
    const { queryByText, getByText } = render(<ShopLandCard {...base} rent="5" aerial={shot} aerialLabel="10, 20" />)
    expect(getByText('Listed for rent')).toBeTruthy()
    expect(queryByText('10, 20')).toBeNull()
    expect(queryByText('Buy')).toBeNull()
  })

  it('has no shot without one', () => {
    const { getByTestId } = render(<ShopLandCard {...base} />)
    expect(getByTestId('land-card').querySelector('[data-state]')).toBeNull()
  })
})
