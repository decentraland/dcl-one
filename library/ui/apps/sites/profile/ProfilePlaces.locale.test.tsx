// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { OWNER_EMPTY_TITLE, PlacesOwnerEmpty, ProfilePlaces } from './ProfilePlaces'

afterEach(cleanup)

function inLocale(locale: SitesLocale, children: ReactNode) {
  return render(
    <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>
      {children}
    </SitesLocaleContext.Provider>
  )
}

const NO_OP = () => {}

describe('ProfilePlaces language', () => {
  it("names the owner's filters and the loading line in the site's language", () => {
    inLocale('ko', <ProfilePlaces own view="places" onView={NO_OP} state={{ kind: 'loading' }} />)
    expect(screen.getByRole('tablist', { name: '표시할 장소' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '내 장소' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '즐겨찾기' })).toBeTruthy()
    expect(screen.getByRole('status')).toHaveTextContent('장소를 불러오는 중')
  })

  it('translates the card attribution and travel action', () => {
    const card = { id: 'p', title: 'Plaza', creator: { name: 'Alice' }, jumpHref: '/play/' }
    inLocale(
      'es',
      <ProfilePlaces
        own
        view="places"
        onView={NO_OP}
        state={{ kind: 'list', count: '1 lugar', cards: [card] }}
      />
    )
    expect(screen.getByText('Por')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Entrar' })).toBeTruthy()
  })

  it("writes each owner's empty My Places in the site's language", () => {
    inLocale(
      'es',
      <PlacesOwnerEmpty hasClaimedName={false} manageWorldHref="/worlds" getNameHref="/names" />
    )
    expect(screen.getByText('Todavía no hay nada, pero es fácil cambiarlo')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Obtén un nombre' })).toBeTruthy()
    cleanup()
    inLocale(
      'es',
      <PlacesOwnerEmpty hasClaimedName manageWorldHref="/worlds" getNameHref="/names" />
    )
    expect(screen.getByRole('link', { name: 'Administrar World' })).toBeTruthy()
  })

  it('keeps the exported title in English for callers that have not moved to the copy table', () => {
    expect(OWNER_EMPTY_TITLE).toBe("Nothing here yet, but that's easy to change")
  })
})
