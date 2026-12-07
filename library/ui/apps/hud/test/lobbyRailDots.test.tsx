import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LobbyRail } from '../features/lobby/LobbyRail'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('LobbyRail dots', () => {
  it('moves to the page of the pressed dot', async () => {
    // Six 200px cards 10px apart in a 400px viewport: three pages of two.
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.card ?? 0) * 210
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400)
    await act(async () => {
      render(
        <LobbyRail perPage={2} label="Live Events">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} data-card={i}>
              Event {i + 1}
            </div>
          ))}
        </LobbyRail>
      )
    })
    expect(screen.getByRole('button', { name: 'Page 1' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'Page 3' })).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Page 2' })))
    expect(screen.getByRole('button', { name: 'Page 2' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'Page 1' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('button', { name: 'Page 3' })).not.toHaveAttribute('aria-current')
  })
})
