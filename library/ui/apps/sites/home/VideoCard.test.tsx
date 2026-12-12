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
})
