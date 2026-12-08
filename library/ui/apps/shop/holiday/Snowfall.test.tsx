import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Snowfall } from './Snowfall'

const motion = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }))

afterEach(() => vi.unstubAllGlobals())

describe('when the Snowfall falls', () => {
  it('should draw each layer on its own canvas, hidden from assistive technology', () => {
    motion(false)
    render(
      <>
        <Snowfall depth="back" />
        <Snowfall depth="front" />
      </>
    )
    expect(screen.getByTestId('snowfall-back')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByTestId('snowfall-back')).toHaveAttribute('data-depth', 'back')
    expect(screen.getByTestId('snowfall-front')).toHaveAttribute('data-depth', 'front')
  })

  it('should render nothing for a reader who asked for less motion', () => {
    motion(true)
    render(<Snowfall depth="back" />)
    expect(screen.queryByTestId('snowfall-back')).toBeNull()
  })
})
