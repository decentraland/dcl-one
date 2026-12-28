import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProfilePanel } from '../../features/profile/ProfilePanel'
import type { ProfileState } from '../../features/session/useEngineSession'
import { fakeSession } from '../harness'

function panel(over: Partial<ProfileState>): ProfileState {
  return { ...fakeSession().profile, open: true, toggle: vi.fn(), ...over }
}

describe('profile panel clicks', () => {
  it('close button toggles the panel', async () => {
    const p = panel({ data: { address: '0xme', name: 'Me', hasClaimedName: false, isGuest: true } })
    render(<ProfilePanel profile={p} onOpenLink={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Close profile/i }))
    expect(vi.mocked(p.toggle)).toHaveBeenCalledTimes(1)
  })

  it('renders profile links as anchors that open only through onOpenLink', () => {
    const onOpenLink = vi.fn()
    const p = panel({
      data: {
        address: '0xme',
        name: 'Me',
        hasClaimedName: true,
        isGuest: false,
        links: [{ title: 'Twitter', url: 'https://x.com/me' }]
      }
    })
    render(<ProfilePanel profile={p} onOpenLink={onOpenLink} />)
    const link = screen.getByRole('link', { name: 'Twitter' })
    expect(link).toHaveAttribute('href', 'https://x.com/me')
    expect(link).toHaveAttribute('target', '_blank')
    expect(fireEvent.click(link)).toBe(false) // the browser's own navigation is prevented
    expect(onOpenLink).toHaveBeenCalledTimes(1)
    expect(onOpenLink).toHaveBeenCalledWith('https://x.com/me')
  })

  it('should draw only links a browser opens as a page', () => {
    const p = panel({
      data: {
        address: '0xme',
        name: 'Me',
        hasClaimedName: true,
        isGuest: false,
        // a profile deployed outside the HUD may carry any scheme
        links: [{ title: 'Script', url: 'javascript:alert(1)' }, { title: 'Data', url: 'data:text/html,x' }, { title: 'Site', url: 'https://example.com' }]
      }
    })
    render(<ProfilePanel profile={p} onOpenLink={vi.fn()} />)
    expect(screen.getAllByRole('link').map((l) => l.textContent)).toEqual(['Site'])
    expect(screen.queryByText('Script')).toBeNull()
  })

  it('shows the unavailable state with no profile data', () => {
    render(<ProfilePanel profile={panel({ data: null })} onOpenLink={vi.fn()} />)
    expect(screen.getByText(/Profile unavailable/i)).toBeInTheDocument()
  })
})
