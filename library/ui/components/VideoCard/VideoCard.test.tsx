import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VideoCard } from './VideoCard'

const item = { id: 'a', image: '/a.webp', video: '/a.mp4', creator: { name: 'A' } }
const labels = {
  play: 'Play',
  pause: 'Pause',
  mute: 'Mute',
  unmute: 'Unmute',
  seek: 'Seek video',
  loading: 'Loading video'
}

describe('VideoCard', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    // A 22-second clip, so the seek bar is enabled and can take the focus.
    Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
      configurable: true,
      get: () => 22
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete (HTMLMediaElement.prototype as { duration?: number }).duration
  })

  describe('when a started clip waits for data after a seek', () => {
    it('should keep its seek bar, so the keyboard focus stays on it', async () => {
      const { container } = render(<VideoCard item={item} labels={labels} as="div" />)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Play: A' })))
      const seek = screen.getByRole('slider', { name: 'Seek video' })
      seek.focus()
      act(() => {
        fireEvent(container.querySelector('video')!, new Event('waiting'))
      })
      expect(container.querySelector('[data-state]')?.getAttribute('data-state')).toBe('loading')
      expect(screen.getByRole('slider', { name: 'Seek video' })).toBe(seek)
      expect(document.activeElement).toBe(seek)
    })
  })

  describe('when a clip that never played is loading', () => {
    it('should show no controls yet', async () => {
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockReturnValue(new Promise(() => {}))
      render(<VideoCard item={item} labels={labels} as="div" />)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Play: A' })))
      expect(screen.queryByRole('slider', { name: 'Seek video' })).toBeNull()
    })
  })

  describe('when the clip has not played', () => {
    it('should show the duration badge and the play mark, and no controls', () => {
      const { container } = render(<VideoCard item={item} labels={labels} as="div" />)
      expect(container.querySelector('[data-state]')?.getAttribute('data-state')).toBe('default')
      expect(container.textContent).toContain('0:22')
      expect(screen.queryByRole('slider')).toBeNull()
    })
  })

  describe('when the creator has a line of info', () => {
    it('should show it in the footer, and leave it out when there is none', () => {
      const { rerender } = render(<VideoCard item={{ ...item, info: 'Creator info' }} labels={labels} as="div" />)
      expect(screen.getByText('Creator info')).toBeTruthy()
      rerender(<VideoCard item={item} labels={labels} as="div" />)
      expect(screen.queryByText('Creator info')).toBeNull()
    })
  })

  describe('when the creator has a profile link', () => {
    it('should link the name to it', () => {
      render(<VideoCard item={{ ...item, creator: { name: 'A', href: '/profile/a' } }} labels={labels} as="div" />)
      expect(screen.getByRole('link', { name: 'A' }).getAttribute('href')).toBe('/profile/a')
    })
  })

  describe('when the clip plays', () => {
    it('should show the controls and toggle the sound from the sound button', async () => {
      render(<VideoCard item={item} labels={labels} as="div" />)
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Play: A' })))
      expect(screen.getByRole('slider', { name: 'Seek video' })).toBeTruthy()
      const sound = screen.getByRole('button', { name: /^(Mute|Unmute)$/ })
      const before = sound.getAttribute('aria-label')
      fireEvent.click(sound)
      expect(screen.getByRole('button', { name: /^(Mute|Unmute)$/ }).getAttribute('aria-label')).not.toBe(before)
    })
  })
})
