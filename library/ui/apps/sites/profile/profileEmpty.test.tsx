import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CollectiblesPanel } from './collectibles'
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
    expect(grid.querySelectorAll('[aria-busy="true"]')).toHaveLength(5)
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
