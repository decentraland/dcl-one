import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CollectionCardView } from './CollectionCardView'

describe('CollectionCardView', () => {
  it("is the host's link around the name, status, item count and update, with the badges in their corners", () => {
    render(
      <CollectionCardView
        name="Summer drop"
        mosaic={<div data-testid="mosaic" />}
        status={<span>Published</span>}
        renderRole={(className) => <span className={className}>Collaborator</span>}
        renderReply={(className) => <span className={className}>New reply</span>}
        itemCount="4 items"
        updated="Updated 2 days ago"
        renderLink={(props) => <a href="/c/1" {...props} />}
      />
    )
    const card = screen.getByRole('link')
    expect(card).toHaveAttribute('data-testid', 'collection-card')
    expect(screen.getByRole('heading', { name: 'Summer drop' })).toHaveAttribute(
      'title',
      'Summer drop'
    )
    for (const text of [
      'Published',
      '4 items',
      'Updated 2 days ago',
      'Collaborator',
      'New reply'
    ]) {
      expect(card).toContainElement(screen.getByText(text))
    }
    expect(screen.getByText('Collaborator').className).not.toBe('')
  })

  it('draws no badge the host does not give', () => {
    render(
      <CollectionCardView
        name="Summer drop"
        mosaic={null}
        status={null}
        itemCount="0 items"
        updated="Updated now"
        renderLink={(props) => <a href="/c/1" {...props} />}
      />
    )
    expect(screen.getByRole('link').textContent).toBe('Summer drop0 itemsUpdated now')
  })
})
