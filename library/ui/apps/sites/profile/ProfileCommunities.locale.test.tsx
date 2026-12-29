// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { ProfileCommunities } from './ProfileCommunities'
import { profileCopy } from './profile-copy'

afterEach(cleanup)

function inLocale(locale: SitesLocale, children: ReactNode) {
  return render(
    <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>
      {children}
    </SitesLocaleContext.Provider>
  )
}

const COMMUNITY = {
  id: 'c1',
  picture: '',
  href: '/social/communities/c1',
  ownerName: 'Ada',
  privacy: 'public' as const,
  name: 'Builders',
  joined: true
}

const NO_OP = () => {}

describe('ProfileCommunities language', () => {
  it.each(['zh', 'ja', 'ko'] as const)('uses the owner role for the %s byline', (locale) => {
    inLocale(
      locale,
      <ProfileCommunities
        own={false}
        communities={[COMMUNITY]}
        total={1}
        failed={false}
        retry={NO_OP}
        exploreHref="/communities"
      />
    )
    expect(screen.getByText(`${profileCopy[locale].communityRole.owner} Ada`)).toBeTruthy()
  })

  it("writes the count, the card's open action and owner in the site's language", () => {
    inLocale(
      'es',
      <ProfileCommunities
        own={false}
        communities={[COMMUNITY]}
        total={3}
        failed={false}
        retry={NO_OP}
        exploreHref="/communities"
      />
    )
    expect(screen.getByText('Mostrando 1 de 3 comunidades')).toHaveAttribute('role', 'status')
    expect(screen.getByRole('link', { name: 'Te uniste a Builders' })).toBeTruthy()
    expect(screen.getByText('Por Ada')).toBeTruthy()
    expect(screen.getByText('Pública')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it("writes the owner's empty state and its action in the site's language", () => {
    inLocale(
      'fr',
      <ProfileCommunities
        own
        communities={[]}
        failed={false}
        retry={NO_OP}
        exploreHref="/communities"
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Aucune communauté pour le moment')
    expect(screen.getByRole('link', { name: 'Explorer les communautés' })).toBeTruthy()
  })

  it('writes the failure and its retry in the site language', () => {
    inLocale(
      'ja',
      <ProfileCommunities own={false} failed retry={NO_OP} exploreHref="/communities" />
    )
    expect(screen.getByRole('status')).toHaveTextContent('コミュニティは現在表示できません。')
    expect(screen.getByRole('button', { name: '再試行' })).toBeTruthy()
  })

  it("names a member's empty list in English outside a Sites locale provider", () => {
    render(
      <ProfileCommunities
        own={false}
        communities={[]}
        failed={false}
        retry={NO_OP}
        exploreHref="/communities"
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'This member has not joined any communities yet.'
    )
  })
})

describe("A community card's role and members count", () => {
  it('keeps the English text the cards showed before', () => {
    const english = profileCopy.en
    expect(english.communityMembers(1343)).toBe('1.3K Members')
    expect(english.communityMembers(1)).toBe('1 Members')
    expect(english.communityRole).toEqual({ owner: 'Owner', moderator: 'Moderator' })
  })

  it('writes them in every other language, not in English', () => {
    for (const [locale, copy] of Object.entries(profileCopy)) {
      if (locale === 'en') continue
      expect(copy.communityMembers(1343), locale).not.toMatch(/Members/)
      expect(copy.communityRole.owner, locale).not.toBe('Owner')
      expect(copy.communityRole.moderator, locale).not.toBe('Moderator')
    }
  })

  it('uses the singular for one member where the language has one', () => {
    expect(profileCopy.es.communityMembers(1)).toBe('1 miembro')
    expect(profileCopy.es.communityMembers(2)).toBe('2 miembros')
    expect(profileCopy.fr.communityMembers(1)).toBe('1 membre')
    expect(profileCopy.fr.communityMembers(2)).toBe('2 membres')
  })
})
