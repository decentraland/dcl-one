import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as auth from '@explorer-core/features/auth/sso'
import { PlacesBrowser } from '../../features/places/PlacesBrowser'
import { clearPlacesCache } from '@explorer-core/features/places/placesApi'

// A signed-in personal section signs its request, which needs this app's packages.
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
beforeEach(clearPlacesCache)

describe('when a personal section of the places browser is open', () => {
  const signedIn: auth.StoredLogin = {
    address: '0x1111111111111111111111111111111111111111',
    identity: {
      ephemeralIdentity: { address: '0x2222222222222222222222222222222222222222', publicKey: '', privateKey: '01'.repeat(32) },
      expiration: '2099-01-01T00:00:00Z',
      authChain: [{ type: 'SIGNER', payload: '0x1111111111111111111111111111111111111111', signature: '' }]
    }
  }

  async function openSection(name: string): Promise<HTMLElement> {
    render(<PlacesBrowser onPick={vi.fn()} />)
    await userEvent.click(within(screen.getByRole('group', { name: 'Places sections' })).getByRole('button', { name }))
    const results = screen.getByRole('region', { name: 'Places results' })
    await waitFor(() => expect(results).toHaveAttribute('aria-busy', 'false'))
    return results
  }

  describe('and the player is signed in', () => {
    beforeEach(() => {
      vi.spyOn(auth, 'getLogin').mockResolvedValue(signedIn)
    })

    it('should say nothing is saved yet on an empty Favorites list, offer Explore places, and not ask to sign in', async () => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true, total: 0, data: [] })))))
      const results = await openSection('Favorites')
      expect(screen.getByRole('heading', { level: 2, name: 'Favorites (0)' })).toBeInTheDocument()
      expect(within(results).getByText('Nothing saved yet')).toBeInTheDocument()
      expect(within(results).getByText('Add favorite Places by tapping the heart on a place card or the map. You’ll find them all here.')).toBeInTheDocument()
      expect(within(results).getByRole('button', { name: 'Explore places' })).toBeInTheDocument()
      expect(within(results).queryByText(/Sign in/)).toBeNull()
      expect(within(results).queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it('should offer a NAME on an empty My Places list, opened on the NAME claim page, without asking to sign in', async () => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true, total: 0, data: [] })))))
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      const results = await openSection('My Places')
      expect(within(results).getByText('Nothing here yet—but that’s easy to change')).toBeInTheDocument()
      expect(within(results).getByText(/The easiest way to start is with a NAME/)).toBeInTheDocument()
      expect(within(results).queryByText(/Sign in/)).toBeNull()
      await userEvent.click(within(results).getByRole('button', { name: /Get a name/i }))
      expect(open).toHaveBeenCalledWith(expect.stringMatching(/\/marketplace\/names\/claim$/), '_blank', 'noopener')
    })

    it('should offer Retry when the Favorites request fails', async () => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('unavailable', { status: 503 }))))
      const results = await openSection('Favorites')
      expect(within(results).getByText("Couldn't load places")).toBeInTheDocument()
      expect(within(results).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(within(results).queryByText('Nothing saved yet')).toBeNull()
    })
  })
})
