import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ShopRankingsColumnName, ShopRankingsItem, ShopRankingsMember, ShopRankingsView } from './ShopRankings'

const view = (over = {}) => ({
  rankings: [
    { value: 'wearables', label: 'Wearables' },
    { value: 'creators', label: 'Creators' }
  ],
  ranking: 'wearables',
  onRanking: vi.fn(),
  periods: [
    { value: 'week', label: '7 days' },
    { value: 'all', label: 'All time' }
  ],
  period: 'week',
  onPeriod: vi.fn(),
  filters: [{ label: 'Sort by', value: 'volume', options: [{ value: 'volume', label: 'Volume' }, { value: 'sales', label: 'Items' }], onChange: vi.fn() }],
  ...over
})

describe('when the rankings are shown', () => {
  it('should name the open ranking, the period and each filter, and report a change', () => {
    const props = view()
    render(<ShopRankingsView {...props}>rows</ShopRankingsView>)
    expect(screen.getByRole('region', { name: 'Rankings' })).toBeInTheDocument()
    const rankings = screen.getByRole('tablist', { name: 'Ranking' })
    expect(within(rankings).getByRole('tab', { name: 'Wearables' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: 'Wearables' })).toHaveTextContent('rows')
    fireEvent.click(within(rankings).getByRole('tab', { name: 'Creators' }))
    expect(props.onRanking).toHaveBeenCalledWith('creators')
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Period' })).getByRole('tab', { name: 'All time' }))
    expect(props.onPeriod).toHaveBeenCalledWith('all')
    fireEvent.click(screen.getByRole('combobox', { name: /Sort by/ }))
    fireEvent.click(screen.getByRole('option', { name: 'Items' }))
    expect(props.filters[0]!.onChange).toHaveBeenCalledWith('sales')
  })
})

describe('when the keyboard moves between the choices', () => {
  function Stateful() {
    const [ranking, setRanking] = useState('wearables')
    const [period, setPeriod] = useState('week')
    return (
      <ShopRankingsView {...view({ ranking, period })} onRanking={setRanking} onPeriod={setPeriod}>
        {`${ranking} ${period}`}
      </ShopRankingsView>
    )
  }

  it.each([
    ['Ranking', 'Wearables', 'Creators', 'Period', '7 days'],
    ['Period', '7 days', 'All time', 'Ranking', 'Wearables']
  ])('should choose with the arrows, Home and End in %s alone, and name its panel after the choice', (list, first, last, other, kept) => {
    render(<Stateful />)
    const tab = (name: string) => within(screen.getByRole('tablist', { name: list })).getByRole('tab', { name })
    const open = (name: string) => {
      expect(tab(name)).toHaveFocus()
      expect(tab(name)).toHaveAttribute('aria-selected', 'true')
      expect(tab(name)).toHaveAttribute('tabindex', '0')
      expect(screen.getByRole('tabpanel', { name })).toHaveAttribute('id', tab(name).getAttribute('aria-controls')!)
      expect(within(screen.getByRole('tablist', { name: other })).getByRole('tab', { name: kept })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByRole('tabpanel', { name: kept })).toBeInTheDocument()
    }
    act(() => tab(first).focus())
    for (const [key, lands] of [['ArrowRight', last], ['Home', first], ['End', last], ['ArrowLeft', first]] as const) {
      fireEvent.keyDown(document.activeElement!, { key })
      open(lands)
    }
  })
})

describe('when a row is shown', () => {
  it('should link the item and its creator, with the detail under them', () => {
    render(<ShopRankingsItem name="Neon Jacket" href="/item" creator={{ name: 'Aurora', href: '/aurora' }} detail={['Epic', '12 sold']} />)
    expect(screen.getByRole('link', { name: 'Neon Jacket' })).toHaveAttribute('href', '/item')
    expect(screen.getByRole('link', { name: 'Aurora' })).toHaveAttribute('href', '/aurora')
    expect(screen.getByRole('link', { name: 'Neon Jacket' }).parentElement).toHaveTextContent('Neon Jacketby AuroraEpic · 12 sold')
  })

  it('should link a member once, with a blockie while they have no picture', () => {
    const { container } = render(<ShopRankingsMember name="Aurora" href="/aurora" address="0x00000000000000000000000000000000000000a1" />)
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(container.querySelector('svg')).not.toBeNull()
  })
})

describe('when a column needs explaining', () => {
  it('should explain it on keyboard focus', async () => {
    render(<ShopRankingsColumnName tip="Includes only primary sales.">Total Volume</ShopRankingsColumnName>)
    const info = screen.getByRole('button', { name: 'About Total Volume' })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    act(() => info.focus())
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Includes only primary sales.')
    expect(info).toHaveAccessibleDescription('Includes only primary sales.')
    fireEvent.keyDown(info, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    expect(info).toHaveFocus()
    expect(info).toHaveAccessibleDescription('Includes only primary sales.')
  })
})
