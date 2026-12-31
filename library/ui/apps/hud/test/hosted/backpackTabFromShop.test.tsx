// DOMAIN: a purchase's Go to backpack, in the real HUD: the host's Shop page asks for the Backpack on the tab of what
// was bought, and it opens there.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { resetPopups } from '../../design'
import type { HudShopProps } from '../../App'
import { enterAsGuest } from '../harness'
import { forgetSession, renderHud } from '../hudApp'

// The App reads its entry url as it loads: jsdom is no browser the engine runs on, so the gate is skipped.
vi.hoisted(() => history.replaceState(null, '', '/?nogate=1'))

vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)

afterEach(() => {
  act(() => resetPopups())
  forgetSession()
})

/** A host Shop page with the two ways out its purchases take. */
function Shop({ session, onNavigate }: HudShopProps): React.JSX.Element | null {
  if (!session.shop.open) return null
  return (
    <>
      <button type="button" onClick={() => onNavigate('backpack', 'emotes')}>Bought an emote</button>
      <button type="button" onClick={() => onNavigate('backpack')}>Backpack</button>
    </>
  )
}

/** Whether the Backpack's section `name` is the one it shows. */
const selected = (name: string): string | null => screen.getByRole('button', { name }).getAttribute('aria-current')

describe("a purchase's Go to backpack", () => {
  it.each([
    ['Emotes, for an emote', 'Bought an emote', 'Emotes'],
    ['Wearables when it names no tab', 'Backpack', 'Wearables']
  ])('opens the Backpack on %s', async (_name, button, tab) => {
    const h = renderHud(Shop)
    await enterAsGuest(h)
    act(() => h.session().shop.toggle())
    fireEvent.click(await screen.findByRole('button', { name: button }))
    await waitFor(() => expect(h.session().backpack.open).toBe(true))
    expect(selected(tab)).toBe('true')
  })
})
