// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { palette } from '../../../foundations/colors/colors'
import { contrastRatio, mixColors, mixWithWhite } from '../../../components/ProfilePic/nameColor'
import { ProfileFriendsDialog } from './ProfileOwnerActions'

function Link({ to, ...props }: ComponentProps<'a'> & { to: string }) {
  return <a href={to} {...props} />
}

const FRIENDS = [
  {
    key: '0x1',
    href: '/profile/0x1',
    name: 'Sam',
    addressLabel: '0x1...0001',
    nameColor: '#caff73',
    verified: true
  },
  {
    key: '0x2',
    href: '/profile/0x2',
    name: 'Lee',
    addressLabel: '0x2...0002',
    nameColor: '#405eff'
  }
]

type Props = ComponentProps<typeof ProfileFriendsDialog>

function show(props: Partial<Props> = {}) {
  return render(dialog(props))
}

function dialog(props: Partial<Props>) {
  return (
    <ProfileFriendsDialog
      total={21}
      friends={FRIENDS}
      pending={false}
      failed={false}
      loadingMore={false}
      showMore
      moreFailed={false}
      close={() => undefined}
      onRetry={() => undefined}
      onMore={() => undefined}
      linkComponent={Link}
      {...props}
    />
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ProfileFriendsDialog', () => {
  it.each([false, true])('returns via an icon-only chevron (mutual=%s)', async (mutual) => {
    const user = userEvent.setup()
    const onBack = vi.fn()
    show({ mutual, profileView: { title: 'Sam', content: 'Profile content', onBack } })
    const back = screen.getByRole('button', {
      name: mutual ? 'Back to mutual friends' : 'Back to friends'
    })
    expect(back.textContent).toBe('')
    expect(back.querySelector('svg')).not.toBeNull()
    expect(back.dataset.appearance).toBe('none')
    await user.click(back)
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('shows the verified mark only beside a claimed name, in the member’s name colour', () => {
    show()

    const sam = screen.getByRole('link', { name: /Sam/ })
    expect(sam.querySelector('[role="img"][aria-label="Verified"]')).not.toBeNull()
    const name = screen.getByText('Sam').parentElement as HTMLElement
    expect(name.style.getPropertyValue('--name-color')).toBe('#caff73')
    expect(
      screen.getByRole('link', { name: /Lee/ }).querySelector('[aria-label="Verified"]')
    ).toBeNull()
  })

  it('lifts a name colour too dark for the card toward white until it reads there and on hover', () => {
    show()

    const lee = screen.getByText('Lee').parentElement as HTMLElement
    const shown = lee.style.getPropertyValue('--name-color')
    expect(shown).not.toBe('#405eff')
    const surface = palette.brand.purpleDark
    const glow = mixColors(surface, palette.rarities.mythic, 0.252)
    for (const background of [surface, glow]) {
      expect(contrastRatio(shown, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(shown, mixWithWhite(background, 0.1))).toBeGreaterThanOrEqual(4.5)
    }
  })

  describe('with an IntersectionObserver', () => {
    let reach: () => void

    beforeEach(() => {
      reach = () => undefined
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
            reach = () => callback([{ isIntersecting: true }])
          }
          observe() {}
          disconnect() {}
        }
      )
    })

    it('loads the next page when the end of the list scrolls into view, without a Load more button', () => {
      const onMore = vi.fn()
      show({ onMore })

      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
      act(() => reach())
      expect(onMore).toHaveBeenCalledTimes(1)
    })

    it('rechecks the end after a fast page and ignores callbacks from retired observers', () => {
      const onMore = vi.fn()
      const { rerender, unmount } = show({ friends: FRIENDS.slice(0, 1), onMore })
      const first = reach
      act(() => first())
      expect(onMore).toHaveBeenCalledTimes(1)

      rerender(dialog({ friends: FRIENDS, onMore }))
      const next = reach
      act(() => first())
      expect(onMore).toHaveBeenCalledTimes(1)
      act(() => next())
      expect(onMore).toHaveBeenCalledTimes(2)

      unmount()
      act(() => next())
      expect(onMore).toHaveBeenCalledTimes(2)
    })

    it('offers Try again when the next page failed', () => {
      show({ moreFailed: true })

      expect(screen.getByText('More friends could not be loaded.')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    })

    it('keeps Load more while a search filters the loaded friends', async () => {
      const user = userEvent.setup()
      show()

      await user.type(screen.getByLabelText('Search friends'), 'Sam')
      expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy()
    })
  })
})
