import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { TabsLinkProps } from '../../../index'
import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { ProfileFrame, ProfileMenuAction, type ProfileMobileNav } from './ProfileFrame'

const TABS = [
  { id: 'overview', label: 'Overview', href: '/profile/0xabc' },
  { id: 'places', label: 'Places', href: '/profile/0xabc/places' }
]

function Anchor(props: TabsLinkProps) {
  return <a {...props} />
}

function frame(view: ProfileMobileNav['view'], options: { inDialog?: boolean } = {}) {
  const onTab = vi.fn()
  const onMenu = vi.fn()
  const { container } = render(
    <ProfileFrame
      header={<h1>Member</h1>}
      tabs={TABS}
      active="places"
      onTab={onTab}
      linkComponent={Anchor}
      inDialog={options.inDialog}
      mobile={{
        view,
        items: TABS.map((tab) => ({
          ...tab,
          href: tab.id === 'overview' ? `${tab.href}#overview` : tab.href,
          icon: <svg />
        })),
        title: 'Places',
        menuHref: '/profile/0xabc',
        onMenu
      }}
    >
      <p>Section</p>
    </ProfileFrame>
  )
  return { onTab, onMenu, root: container.firstElementChild as HTMLElement }
}

describe('ProfileFrame phone navigation', () => {
  it('lists one menu row per tab, each leading to its phone URL', () => {
    const { root } = frame('menu')
    expect(root.dataset.mobileView).toBe('menu')
    const rows = within(screen.getByRole('navigation', { name: 'Profile menu' })).getAllByRole(
      'link'
    )
    expect(rows.map((row) => [row.textContent, row.getAttribute('href')])).toEqual([
      ['Overview', '/profile/0xabc#overview'],
      ['Places', '/profile/0xabc/places']
    ])
  })

  it('names the open section on the row that leads back to the menu', () => {
    const { root } = frame('section')
    expect(root.dataset.mobileView).toBe('section')
    const back = screen.getByRole('link', { name: 'Places, back to the profile menu' })
    expect(back.getAttribute('href')).toBe('/profile/0xabc')
  })

  it('reports a pressed row and keeps the link navigation on a page', () => {
    const { onTab } = frame('menu')
    const row = within(screen.getByRole('navigation', { name: 'Profile menu' })).getByRole('link', {
      name: 'Places'
    })
    expect(fireEvent.click(row)).toBe(true)
    expect(onTab).toHaveBeenCalledWith('places')
  })

  it('leaves a modified click to the browser', () => {
    const { onTab } = frame('menu')
    const row = within(screen.getByRole('navigation', { name: 'Profile menu' })).getByRole('link', {
      name: 'Places'
    })
    fireEvent.click(row, { metaKey: true })
    expect(onTab).not.toHaveBeenCalled()
  })

  it('swaps views in place inside a dialog, without following the links', () => {
    const { onTab, onMenu } = frame('section', { inDialog: true })
    const row = within(screen.getByRole('navigation', { name: 'Profile menu' })).getByRole('link', {
      name: 'Overview'
    })
    expect(fireEvent.click(row)).toBe(false)
    expect(onTab).toHaveBeenCalledWith('overview')
    expect(
      fireEvent.click(screen.getByRole('link', { name: 'Places, back to the profile menu' }))
    ).toBe(false)
    expect(onMenu).toHaveBeenCalledTimes(1)
  })
})

describe('ProfileFrame tab bar', () => {
  it('scrolls sideways when its tabs do not fit, with the sliding indicator', () => {
    frame('section')
    const bar = screen.getByRole('tablist', { name: 'Profile sections' })
    expect(bar.className).toMatch(/scrollable/)
    expect(bar.querySelector('[role="presentation"]')).not.toBeNull()
  })

  it('returns the bar to its start for the first tab', () => {
    const view = (active: string) => (
      <ProfileFrame
        header={null}
        tabs={TABS}
        active={active}
        onTab={() => {}}
        linkComponent={Anchor}
        mobile={{ view: 'section', items: [], title: '', menuHref: '/', onMenu: () => {} }}
      >
        {null}
      </ProfileFrame>
    )
    const { rerender } = render(view('places'))
    const bar = screen.getByRole('tablist', { name: 'Profile sections' })
    bar.scrollLeft = 120
    rerender(view('overview'))
    expect(bar.scrollLeft).toBe(0)
  })
})

describe('ProfileMenuAction', () => {
  it('runs its action when pressed', () => {
    const onClick = vi.fn()
    render(<ProfileMenuAction label="Logout" onClick={onClick} />)
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('ProfileFrame phone focus', () => {
  const view = (mobileView: ProfileMobileNav['view'], onMenu = () => {}) => (
    <ProfileFrame
      header={null}
      tabs={TABS}
      active="places"
      onTab={() => {}}
      linkComponent={Anchor}
      inDialog
      mobile={{
        view: mobileView,
        items: TABS.map((tab) => ({ ...tab, icon: null })),
        title: 'Places',
        menuHref: '/profile/0xabc',
        onMenu
      }}
    >
      {null}
    </ProfileFrame>
  )

  it('leaves the focus alone when the page settles on a section by itself', () => {
    const { rerender } = render(view('menu'))
    rerender(view('section'))
    expect(document.activeElement).toBe(document.body)
  })

  it('moves the focus to the back row after a menu row press', () => {
    const { rerender } = render(view('menu'))
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Profile menu' })).getByRole('link', {
        name: 'Places'
      })
    )
    rerender(view('section'))
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Places, back to the profile menu'
    )
  })
})

describe('ProfileFrame language', () => {
  it("names its tab bar, menu and back row in the site's language", () => {
    const view = (locale: SitesLocale) => (
      <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>
        <ProfileFrame
          header={<h1>Member</h1>}
          tabs={TABS}
          active="places"
          onTab={() => {}}
          linkComponent={Anchor}
          mobile={{
            view: 'section',
            items: TABS.map((tab) => ({ ...tab, icon: <svg /> })),
            title: 'Lugares',
            menuHref: '/profile/0xabc',
            onMenu: () => {}
          }}
        >
          <p>Section</p>
        </ProfileFrame>
      </SitesLocaleContext.Provider>
    )
    const { rerender } = render(view('es'))
    expect(screen.getByRole('tablist', { name: 'Secciones del perfil' })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: 'Menú del perfil', hidden: true })).toBeTruthy()
    expect(
      screen.getByRole('link', { name: 'Lugares, volver al menú del perfil', hidden: true })
    ).toBeTruthy()

    rerender(view('fr'))
    expect(screen.getByRole('tablist', { name: 'Sections du profil' })).toBeTruthy()
    rerender(view('zh'))
    expect(screen.getByRole('tablist', { name: '个人资料分区' })).toBeTruthy()
    rerender(view('ko'))
    expect(screen.getByRole('tablist', { name: '프로필 섹션' })).toBeTruthy()
    rerender(view('ja'))
    expect(screen.getByRole('tablist', { name: 'プロフィールのセクション' })).toBeTruthy()
    rerender(view('en'))
    expect(screen.getByRole('tablist', { name: 'Profile sections' })).toBeTruthy()
  })

  it('stays in English outside a Sites locale provider', () => {
    frame('menu')
    expect(screen.getByRole('tablist', { name: 'Profile sections' })).toBeTruthy()
  })
})
