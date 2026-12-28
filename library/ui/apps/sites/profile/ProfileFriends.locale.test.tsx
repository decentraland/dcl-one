// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { profileCopy } from './profile-copy'
import {
  ProfileFriendsButton,
  ProfileFriendsDialog,
  ProfileInviteButton
} from './ProfileOwnerActions'

afterEach(cleanup)

const NO_OP = () => {}

function Link({ to, ...props }: ComponentProps<'a'> & { to: string }) {
  return <a href={to} {...props} />
}

function inLocale(locale: SitesLocale, children: ReactNode) {
  return render(
    <SitesLocaleContext.Provider value={{ locale, onSelect: NO_OP }}>
      {children}
    </SitesLocaleContext.Provider>
  )
}

const FRIENDS = [
  { key: '0x1', href: '/profile/0x1', name: 'Sam', addressLabel: '0x1...0001', verified: true },
  { key: '0x2', href: '/profile/0x2', name: 'Lee', addressLabel: '0x2...0002' }
]

type DialogProps = ComponentProps<typeof ProfileFriendsDialog>

function friendsDialog(props: Partial<DialogProps> = {}) {
  return (
    <ProfileFriendsDialog
      total={2}
      friends={FRIENDS}
      pending={false}
      failed={false}
      loadingMore={false}
      showMore={false}
      moreFailed={false}
      close={NO_OP}
      onRetry={NO_OP}
      onMore={NO_OP}
      linkComponent={Link}
      {...props}
    />
  )
}

describe('Friends dialog language', () => {
  it('names the close control inside a friend profile', () => {
    inLocale('es', friendsDialog({ profileView: { title: 'Sam', content: 'Sam', onBack: NO_OP } }))
    expect(screen.getByRole('button', { name: 'Cerrar' })).toBeTruthy()
  })

  it('uses the same Japanese term in friendship notices as in the controls', () => {
    const n = profileCopy.ja.friends.notices
    for (const message of [
      n.requestSent,
      n.requestCancelled,
      n.nowFriends('Sam'),
      n.requestRejected,
      n.removed('Sam'),
      n.friendshipFailed
    ]) {
      expect(message).toContain('友だち')
    }
  })

  it("titles the dialog and names its search, rows and verified mark in the site's language", async () => {
    inLocale('es', friendsDialog())
    expect(screen.getByText('Amigos (2)')).toBeTruthy()
    expect(screen.getAllByText('Ver perfil')).toHaveLength(2)
    expect(screen.getByRole('img', { name: 'Verificado' })).toBeTruthy()
    await userEvent.setup().type(screen.getByLabelText('Buscar amigos'), 'sam')
    expect(screen.getByRole('button', { name: 'Cerrar' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Borrar búsqueda' })).toBeTruthy()
    expect(screen.getByText('1 amigo coincide con tu búsqueda.')).toBeTruthy()
  })

  it('writes the mutual title, its failure and its retry in the site language', () => {
    inLocale('fr', friendsDialog({ mutual: true, friends: undefined, failed: true }))
    expect(screen.getByText('Amis en commun (2)')).toBeTruthy()
    expect(screen.getByText('Les amis en commun sont indisponibles pour le moment.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy()
  })

  it('writes the empty list in the site language', () => {
    inLocale('ja', friendsDialog({ total: 0, friends: [] }))
    expect(screen.getByText('まだ友だちがいません。')).toBeTruthy()
  })

  it('stays in English outside a Sites locale provider', () => {
    render(friendsDialog())
    expect(screen.getByText('Friends (2)')).toBeTruthy()
  })
})

describe('Friends and invite buttons language', () => {
  it.each(Object.keys(profileCopy) as SitesLocale[])(
    'emphasizes only the count in the %s mutual label',
    (locale) => {
      inLocale(locale, <ProfileFriendsButton count={16} mutual onOpen={NO_OP} />)
      const copy = profileCopy[locale].friends
      const button = screen.getByRole('button', { name: copy.mutualButtonName(16) })
      expect(button.textContent).toBe(copy.button(16, true))
      expect(button.querySelector('strong')?.textContent).toBe('16')
    }
  )

  it("names the counts and the invite in the site's language", () => {
    inLocale(
      'es',
      <>
        <ProfileFriendsButton count={1} onOpen={NO_OP} />
        <ProfileFriendsButton count={3} mutual onOpen={NO_OP} />
        <ProfileInviteButton href="https://example.org/?referrer=0xabc" />
      </>
    )
    expect(screen.getByRole('button', { name: '1 amigo' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '3 amigos en común' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Invitar amigos' })).toBeTruthy()
  })
})

describe("A friend's profile inside the Friends dialog", () => {
  it('has its loading and failure lines in every language, not the English ones', () => {
    const english = profileCopy.en.friends
    expect(english.loadingProfile).toBe('Loading profile')
    expect(english.profileFailed).toBe('This profile could not be loaded.')
    for (const [locale, copy] of Object.entries(profileCopy)) {
      if (locale === 'en') continue
      expect(copy.friends.loadingProfile, locale).not.toBe(english.loadingProfile)
      expect(copy.friends.profileFailed, locale).not.toBe(english.profileFailed)
    }
  })
})
