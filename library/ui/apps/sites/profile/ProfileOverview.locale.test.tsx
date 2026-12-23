// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { ProfileBadges } from './ProfileBadges'
import { ProfileOverview } from './ProfileOverview'

afterEach(cleanup)

function overview(locale?: SitesLocale) {
  const page = (
    <ProfileOverview
      own={false}
      bio=""
      info={[
        { key: 'country', label: 'Country', value: 'Argentina' },
        { key: '__proto__', label: 'Unknown field', value: 'x' }
      ]}
      links={[]}
      badges={[{ id: 'a', name: 'Explorer' }]}
      badgesLoading={false}
      badgesError={false}
      editHref="/play"
      equipped={null}
    />
  )
  return render(
    locale ? (
      <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>
        {page}
      </SitesLocaleContext.Provider>
    ) : (
      page
    )
  )
}

describe('ProfileOverview language', () => {
  it("writes its headings, empty bio, field names and badge count in the site's language", () => {
    overview('es')
    expect(screen.getByRole('heading', { name: 'Acerca de' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Insignias' })).toBeTruthy()
    expect(screen.getByText('Este miembro todavía no agregó una biografía.')).toBeTruthy()
    expect(screen.getByText('País')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('1 insignia')
  })

  it("keeps the caller's label for a field it has no name for", () => {
    overview('ja')
    expect(screen.getByText('Unknown field')).toBeTruthy()
  })

  it('stays in English outside a Sites locale provider', () => {
    overview()
    expect(screen.getByRole('heading', { name: 'About' })).toBeTruthy()
    expect(screen.getByText('Country')).toBeTruthy()
  })
})

describe('ProfileBadges without copy', () => {
  it('stays in English inside a Sites locale provider, for consumers that do not pass copy', () => {
    render(
      <SitesLocaleContext.Provider value={{ locale: 'ko', onSelect: () => {} }}>
        <ProfileBadges badges={[]} loading={false} emptyText="None" />
      </SitesLocaleContext.Provider>
    )
    expect(screen.getByRole('heading', { name: 'Badges' })).toBeTruthy()
  })
})
