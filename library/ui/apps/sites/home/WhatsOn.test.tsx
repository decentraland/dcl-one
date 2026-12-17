import { fireEvent, render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import { GeneralCopy, MenusShare } from '../../../foundations/icons'
import { WhatsOn, type WhatsOnProps } from './WhatsOn'

const page = (image: string) =>
  renderToStaticMarkup(
    <WhatsOn
      title="What's On"
      cards={[{ id: 'ev', title: 'Party', image, href: '/whats-on?id=ev' }]}
      labels={{ live: 'Live', by: 'by', jumpIn: 'Jump In' }}
      carouselLabels={{
        previous: 'Previous',
        next: 'Next',
        goTo: (n) => `Go to ${n}`,
        position: (n, total) => `${n} of ${total}`
      }}
      viewAll={{ label: 'View All', href: '/whats-on' }}
    />
  )

describe('WhatsOn', () => {
  it('should draw each card as the live event card with its cover', () => {
    const html = page('/content/contents/bafy1')
    expect(html).toContain('class="card day isLive"')
    expect(html).toContain('src="/content/contents/bafy1"')
  })

  it('should keep an image address with a quote inside the src attribute', () => {
    const html = page('https://example.org/a.png"); color: red; x: url("')
    expect(html).not.toContain('background-image')
    expect(html).toContain('src="https://example.org/a.png%22);%20color:%20red;%20x:%20url(%22"')
  })
})

describe('when the live event has a start and public attendees', () => {
  let props: WhatsOnProps

  beforeEach(() => {
    props = {
      title: "What's On",
      cards: [
        {
          id: 'ev',
          title: 'Party',
          image: null,
          href: '/events?id=ev',
          users: 1,
          usersLabel: '1 online',
          share: true,
          started: { dateTime: '2026-11-27T10:00:00.000Z', label: 'Started 5 min ago' },
          attendees: [{ id: 'ada', name: 'Ada', avatarUrl: '/profile-images/entities/face.png' }]
        }
      ],
      labels: {
        live: 'Live',
        by: 'by',
        jumpIn: 'Jump In',
        activity: {
          attendees: 'Event attendees',
          copyLink: (title) => `Copy event link: ${title}`,
          copied: 'Copied',
          copyFailed: 'Could not copy'
        }
      },
      carouselLabels: {
        previous: 'Previous',
        next: 'Next',
        goTo: (n) => `Go to ${n}`,
        position: (n, total) => `${n} of ${total}`
      },
      viewAll: { label: 'View All', href: '/events' }
    }
  })

  it('should show a single event without duplicate side cards', () => {
    render(<WhatsOn {...props} />)
    const carousel = screen.getByRole('group', { name: props.title })
    expect(within(carousel).getAllByText('Party')).toHaveLength(1)
    expect(within(carousel).getByRole('group', { name: '1 of 1' })).toBeVisible()
  })

  it('should leave a single event in place on swipe and let arrow keys through', () => {
    render(<WhatsOn {...props} />)
    const carousel = screen.getByRole('group', { name: props.title })
    const slide = within(carousel).getByRole('group', { name: '1 of 1' })
    expect(fireEvent.keyDown(slide, { key: 'ArrowRight' })).toBe(true)
    fireEvent.pointerDown(carousel, { button: 0, clientX: 100, clientY: 50 })
    fireEvent.pointerMove(carousel, { buttons: 1, clientX: 10, clientY: 50 })
    expect(carousel).not.toHaveAttribute('data-dragging', 'true')
    fireEvent.pointerUp(carousel, { clientX: 10, clientY: 50 })
    expect(within(carousel).getByRole('group', { name: '1 of 1' })).toBe(slide)
  })

  it('should cancel an active drag when only one event remains', () => {
    const cards = [...props.cards, { id: 'other', title: 'Music', image: null, href: '/music' }]
    const { rerender } = render(<WhatsOn {...props} cards={cards} />)
    const carousel = screen.getByRole('group', { name: props.title })
    expect(carousel).toHaveAttribute('data-dragging', 'false')
    fireEvent.pointerDown(carousel, { button: 0, clientX: 100, clientY: 50 })
    fireEvent.pointerMove(carousel, { buttons: 1, clientX: 10, clientY: 50 })
    expect(carousel).toHaveAttribute('data-dragging', 'true')
    rerender(<WhatsOn {...props} />)
    const slide = within(carousel).getByRole('group', { name: '1 of 1' })
    fireEvent.pointerUp(carousel, { clientX: 10, clientY: 50 })
    expect(fireEvent.click(slide)).toBe(true)
    expect(slide.parentElement?.style.getPropertyValue('--carousel-drag')).toBe('0px')
  })

  it('should expose the start, RSVP profile picture and copy-link action', () => {
    const html = renderToStaticMarkup(<WhatsOn {...props} />)
    expect(html).toContain('dateTime="2026-11-27T10:00:00.000Z">Started 5 min ago')
    expect(html).toContain('src="/profile-images/entities/face.png"')
    expect(html).toContain('aria-label="Event attendees"')
    expect(html).toContain('aria-label="Copy event link: Party"')
  })

  it('should draw the copy mark on the copy-link action, not the share mark', () => {
    const html = renderToStaticMarkup(<WhatsOn {...props} />)
    expect(html).toContain(renderToStaticMarkup(<GeneralCopy size={24} aria-hidden="true" />))
    expect(html).not.toContain(renderToStaticMarkup(<MenusShare size={24} aria-hidden="true" />))
  })

  describe('and the consumer has not supplied activity labels', () => {
    beforeEach(() => {
      delete props.labels.activity
    })

    it('should omit the optional activity content', () => {
      const html = renderToStaticMarkup(<WhatsOn {...props} />)
      expect(html).not.toContain('Started 5 min ago')
      expect(html).not.toContain('face.png')
      expect(html).not.toContain('Copy event link')
    })
  })
})
