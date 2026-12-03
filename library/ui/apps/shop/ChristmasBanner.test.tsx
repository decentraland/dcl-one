import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToString } from 'react-dom/server'
import { hydrateRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChristmasBanner } from './ChristmasBanner'

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Christmas banner', () => {
  it('invites visitors to Genesis City at 0,0 with a tree illustration', () => {
    render(<ChristmasBanner />)
    expect(screen.getByRole('heading', { name: 'Christmas is coming!' })).toBeVisible()
    expect(screen.getByRole('img', { name: 'Snow-covered Christmas tree' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Jump in' })).toHaveAttribute(
      'href',
      '/play/?position=0,0'
    )
  })

  it('remembers a keyboard dismissal on later visits', async () => {
    const user = userEvent.setup()
    const view = render(<ChristmasBanner />)
    screen.getByRole('button', { name: 'Dismiss Christmas banner' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    view.unmount()
    render(<ChristmasBanner />)
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  it('does not show a recurring notice when saved preferences cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Unavailable')
    })
    render(<ChristmasBanner />)
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  it('closes even if storage writes become unavailable', async () => {
    const user = userEvent.setup()
    render(<ChristmasBanner />)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Unavailable')
    })
    await user.click(screen.getByRole('button', { name: 'Dismiss Christmas banner' }))
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  it('hydrates a dismissed banner without flashing it or producing hydration errors', async () => {
    const view = render(<ChristmasBanner />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss Christmas banner' }))
    view.unmount()
    const container = document.createElement('div')
    container.innerHTML = renderToString(<ChristmasBanner />)
    expect(container).toBeEmptyDOMElement()
    document.body.append(container)
    const onRecoverableError = vi.fn()
    let root: ReturnType<typeof hydrateRoot>
    await act(async () => {
      root = hydrateRoot(container, <ChristmasBanner />, { onRecoverableError })
    })
    expect(container).toBeEmptyDOMElement()
    expect(onRecoverableError).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    container.remove()
  })
})
