import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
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

describe('when the Snowfall is rendered on the server and hydrated', () => {
  async function hydrate(reduceOnClient: boolean) {
    // The server has no window: it never knows the reader's preference.
    motion(false)
    const html = renderToString(<Snowfall depth="back" />)
    const container = document.createElement('div')
    container.innerHTML = html
    document.body.appendChild(container)
    motion(reduceOnClient)
    const errors = vi.fn()
    await act(async () => {
      hydrateRoot(container, <Snowfall depth="back" />, { onRecoverableError: errors })
    })
    return { html, container, errors }
  }

  it('should hydrate a reduced-motion reader without a mismatch, and draw no snow', async () => {
    const { html, container, errors } = await hydrate(true)
    expect(html).not.toContain('<canvas')
    expect(errors).not.toHaveBeenCalled()
    expect(container.querySelector('canvas')).toBeNull()
    container.remove()
  })

  it('should hydrate the same and start the snow once mounted when motion is allowed', async () => {
    const { container, errors } = await hydrate(false)
    expect(errors).not.toHaveBeenCalled()
    expect(container.querySelector('canvas[data-depth="back"]')).not.toBeNull()
    container.remove()
  })
})
