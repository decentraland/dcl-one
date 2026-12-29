import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { IndexFreshness } from '../../../shop/discovery/freshnessState'
import { ShopIndexNotice } from './ShopIndexNotice'

const NOW = Date.UTC(2026, 0, 2, 12)
const fresh = (over: Partial<IndexFreshness>): IndexFreshness => ({
  kind: 'fresh',
  asOf: NOW - 3_600_000,
  lagSeconds: 0,
  complete: true,
  source: 'the index',
  ...over
})

describe('ShopIndexNotice', () => {
  it('should warn, with its retry, when the index is unavailable', () => {
    const onRetry = vi.fn()
    render(<ShopIndexNotice freshness={{ kind: 'unavailable', displayMessage: 'Not here yet.' }} what="Items" onRetry={onRetry} />)
    const notice = screen.getByRole('status')
    expect(notice).toHaveAttribute('data-tone', 'warning')
    expect(notice).toHaveTextContent('Not here yet.')
    fireEvent.click(screen.getByRole('button'))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it.each([
    ['on its first pass', fresh({ complete: false })],
    ['behind', fresh({ lagSeconds: 7_200 })]
  ])('should inform, with when it was last up to date, while the index is %s', (_, freshness) => {
    render(<ShopIndexNotice freshness={freshness} what="Items" now={NOW} />)
    const notice = screen.getByRole('status')
    expect(notice).toHaveAttribute('data-tone', 'info')
    expect(notice).toHaveTextContent(/1h ago|1 hour ago/)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('should say nothing of a fresh index', () => {
    const { container } = render(<ShopIndexNotice freshness={fresh({})} what="Items" now={NOW} />)
    expect(container).toBeEmptyDOMElement()
  })
})
