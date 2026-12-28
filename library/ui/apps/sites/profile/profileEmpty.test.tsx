import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from '../../../components/ProfilePic/nameColor'
import { CollectiblesPanel } from './collectibles'
import { ProfileBadges } from './ProfileBadges'
import { ProfileCommunities } from './ProfileCommunities'
import { PlacesOwnerEmpty, ProfilePlaces } from './ProfilePlaces'

// Vitest runs from library/ui (its config's root), where jsdom gives no file URL for this module.
const css = (file: string) => readFileSync(join(process.cwd(), 'apps/sites/profile', file), 'utf8')
const emptyRule = /\n\.empty \{\n {2}margin-top: var\(--dcl-space-48\);\n\}/

describe('when a profile tab with filters has nothing to show', () => {
  it('announces the owner title once through the existing communities status', () => {
    const props = { own: true, failed: false, retry: () => {}, exploreHref: '/communities' }
    const { rerender } = render(<ProfileCommunities {...props} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading communities')
    rerender(<ProfileCommunities {...props} communities={[]} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('No communities yet')
    expect(screen.getByText('No communities yet', { selector: 'p' })).toHaveAttribute(
      'aria-hidden',
      'true'
    )
    expect(screen.getByRole('link', { name: 'Explore communities' })).toBeVisible()
  })

  it('should hold the Assets and Photos empty state 48px under the filters', () => {
    render(
      <CollectiblesPanel
        filters={<div role="radiogroup" aria-label="Assets shown" />}
        state={{ kind: 'empty', label: 'No assets yet', children: <p>No assets yet</p> }}
      />
    )
    expect(
      screen.getByText('No assets yet', { selector: 'p:not([role])' }).parentElement
    ).toHaveClass('empty')
    expect(css('collectibles.module.css')).toMatch(emptyRule)
  })

  it('should hold the Places empty state 48px under the filters', () => {
    render(
      <ProfilePlaces
        own
        view="places"
        onView={() => {}}
        state={{ kind: 'empty', title: 'Nothing here yet', children: <p>Owner empty</p> }}
      />
    )
    expect(screen.getByText('Owner empty').parentElement).toHaveClass('empty')
    expect(css('ProfilePlaces.module.css')).toMatch(emptyRule)
  })
})

describe('when the owner has no NAME yet', () => {
  it('should draw the Get a name glyph in the button’s own ink, not the coloured badge', () => {
    render(
      <PlacesOwnerEmpty hasClaimedName={false} manageWorldHref="/worlds" getNameHref="/names" />
    )
    const glyph = screen.getByRole('link', { name: 'Get a name' }).querySelector('svg')!
    const paints = [...glyph.querySelectorAll('[fill], [stroke]')].flatMap((node) => [
      node.getAttribute('fill'),
      node.getAttribute('stroke')
    ])
    expect(
      paints.filter(
        (paint) =>
          paint &&
          paint !== 'none' &&
          paint !== 'currentColor' &&
          paint !== '#000' &&
          paint !== '#fff'
      )
    ).toEqual([])
  })
})

describe('when a profile tab is loading', () => {
  it('draws community card skeletons and announces the loading once', () => {
    const { container } = render(
      <ProfileCommunities
        own
        communities={undefined}
        failed={false}
        retry={() => {}}
        exploreHref="/social"
      />
    )
    expect(screen.getByRole('status').textContent).toBe('\u00a0Loading communities')
    const grid = container.querySelector('ul[aria-hidden="true"]') as HTMLElement
    expect(grid.querySelectorAll('[aria-busy="true"]')).toHaveLength(6)
  })

  it('draws no community skeleton once the read failed', () => {
    const { container } = render(
      <ProfileCommunities
        own
        communities={undefined}
        failed
        retry={() => {}}
        exploreHref="/social"
      />
    )
    expect(container.querySelector('ul')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Communities are unavailable right now.')
  })

  it('draws the asked number of item card skeletons in the collectibles grid', () => {
    const { container } = render(
      <CollectiblesPanel state={{ kind: 'loading', label: 'Loading assets', cards: 8 }} />
    )
    expect(screen.getByRole('status').textContent).toBe('\u00a0Loading assets')
    const cells = [...container.querySelectorAll('ul[aria-hidden="true"] > li')]
    expect(cells).toHaveLength(8)
    // Each cell holds one card skeleton, and no spinner stands in for them.
    expect(screen.getAllByTestId('profile-item-skeleton')).toHaveLength(8)
    expect(cells.every((cell) => cell.querySelector('[data-testid="profile-item-skeleton"]'))).toBe(
      true
    )
    expect(screen.queryByRole('progressbar', { hidden: true })).toBeNull()
  })

  it('keeps the spinner for a loading list that asks for no skeleton', () => {
    const { container } = render(
      <CollectiblesPanel state={{ kind: 'loading', label: 'Loading photos' }} />
    )
    expect(container.querySelector('ul')).toBeNull()
    expect(screen.queryByTestId('profile-item-skeleton')).toBeNull()
    expect(
      screen.getByRole('status').contains(screen.getByRole('progressbar', { hidden: true }))
    ).toBe(true)
  })
})

describe('when a loading list will show no count', () => {
  it('holds no line for one, so the grid stays where the loaded list puts it', () => {
    render(
      <CollectiblesPanel
        state={{ kind: 'loading', label: 'Loading creations', cards: 8, showCount: false }}
      />
    )
    expect(screen.getByRole('status').textContent).toBe('Loading creations')
    expect(screen.getAllByTestId('profile-item-skeleton')).toHaveLength(8)
  })

  it('holds the line when the list shows its count', () => {
    render(
      <CollectiblesPanel
        state={{ kind: 'loading', label: 'Loading assets', cards: 8, showCount: true }}
      />
    )
    expect(screen.getByRole('status').textContent).toBe('\u00a0Loading assets')
  })
})

describe("a profile tab's one-line empty note", () => {
  // Sampled in Chrome behind the note on a member's Communities and Photos, at 1440 and 390, plus the gradient's start.
  const BACKGROUNDS = ['#682d9f', '#672d9c', '#3b1658', '#7434b1']
  const tokens = readFileSync(join(process.cwd(), 'foundations/colors/colors.css'), 'utf8')
  const hexOf = (token: string): string => {
    const value = new RegExp(`--dcl-${token}:\\s*([^;]+);`).exec(tokens)?.[1]?.trim() ?? ''
    const alias = /^var\(--dcl-([a-z0-9-]+)\)$/.exec(value)
    return alias ? hexOf(alias[1]!) : value
  }

  it.each(['ProfileCommunities.module.css', 'collectibles.module.css', 'ProfilePlaces.module.css'])(
    'reads on the profile gradient in %s',
    (file) => {
      const token = /\n\.note \{\n {2}color: var\(--dcl-([a-z0-9-]+)\);/.exec(css(file))?.[1]
      expect(token).toBe('text-secondary-on-brand')
      const color = hexOf(token!)
      expect(color).toMatch(/^#[0-9a-f]{6}$/i)
      for (const background of BACKGROUNDS) {
        expect(contrastRatio(color, background)).toBeGreaterThanOrEqual(4.5)
      }
    }
  )

  // The count above a list and the empty lines of Overview and Badges: the same grey, for the same reason. The
  // panel behind Overview's lines was sampled at #4f2079 (1440) and #3d1a5c (390).
  it.each([
    ['ProfileCommunities.module.css', 'count'],
    ['ProfilePlaces.module.css', 'count'],
    ['collectibles.module.css', 'count'],
    ['ProfileOverview.module.css', 'empty'],
    ['ProfileBadges.module.css', 'empty']
  ])('draws %s .%s in a grey that reads on the profile', (file, rule) => {
    // The rule's own colour, wherever the selector also stands in a list of selectors.
    const bodies = [...css(file).matchAll(new RegExp(`\\.${rule} \\{([^}]*)\\}`, 'g'))].map(
      (match) => match[1]
    )
    const colors = bodies.flatMap((body) => /color: ([^;]+);/.exec(body ?? '')?.[1] ?? [])
    expect(colors).toEqual(['var(--dcl-text-secondary-on-brand)'])
    for (const background of [...BACKGROUNDS, '#4f2079', '#3d1a5c']) {
      expect(contrastRatio(hexOf('text-secondary-on-brand'), background)).toBeGreaterThanOrEqual(
        4.5
      )
    }
  })

  it('would not read in the greys it replaced', () => {
    for (const token of ['text-disabled', 'text-secondary']) {
      expect(contrastRatio(hexOf(token), '#682d9f')).toBeLessThan(4.5)
    }
  })
})

describe('when the Overview, Places and Photos load', () => {
  it('draws five badge slots and announces the loading once', () => {
    render(<ProfileBadges badges={[]} loading emptyText="No badges yet." />)
    expect(screen.getAllByTestId('profile-badge-skeleton')).toHaveLength(5)
    expect(screen.getByRole('status').textContent).toBe('Loading badges…')
  })

  it('draws no badge slot once loaded', () => {
    render(<ProfileBadges badges={[]} loading={false} emptyText="No badges yet." />)
    expect(screen.queryByTestId('profile-badge-skeleton')).toBeNull()
  })

  it('draws a row of place card skeletons and holds the count line', () => {
    const { container } = render(
      <ProfilePlaces own={false} view="places" onView={() => {}} state={{ kind: 'loading' }} />
    )
    expect(container.querySelectorAll('ul[aria-hidden="true"] [aria-busy="true"]')).toHaveLength(5)
    expect(screen.getByRole('status').textContent).toBe('\u00a0Loading places')
    expect(
      screen.getAllByRole('progressbar', { hidden: true, name: 'Loading places' })
    ).toHaveLength(5)
  })

  it('draws photo frames, not item cards, for a loading gallery', () => {
    const { container } = render(
      <CollectiblesPanel
        state={{ kind: 'loading', label: 'Loading photos', cards: 12, layout: 'photos' }}
      />
    )
    expect(screen.getAllByTestId('profile-photo-skeleton')).toHaveLength(12)
    expect(screen.queryByTestId('profile-item-skeleton')).toBeNull()
    expect(container.querySelector('ul[aria-hidden="true"]')?.className).toMatch(/photos/)
  })
})

describe('when a list drawn as rows loads', () => {
  it('draws row skeletons, not item cards', () => {
    render(
      <CollectiblesPanel
        state={{ kind: 'loading', label: 'Loading assets', cards: 3, layout: 'rows' }}
      />
    )
    expect(screen.getAllByTestId('profile-row-skeleton')).toHaveLength(3)
    expect(screen.queryByTestId('profile-item-skeleton')).toBeNull()
  })
})
