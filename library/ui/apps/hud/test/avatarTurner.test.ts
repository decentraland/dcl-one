// The page's turn of a preview avatar (the Backpack's, the Shop's and the lobby's): a drag in screen pixels sets
// a speed, the avatar coasts after the drag and stops, and stopping the turner ends it at once.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { waitFor } from '@testing-library/react'
import { createAvatarTurner } from '../features/engine/avatarTurner'

const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40))
const sum = (calls: unknown[][]): number => calls.reduce((total, [d]) => total + (d as number), 0)
async function settled(rotate: ReturnType<typeof vi.fn>): Promise<void> {
  let seen = -1
  while (seen !== rotate.mock.calls.length) {
    seen = rotate.mock.calls.length
    await frame()
    await frame()
  }
}

describe('createAvatarTurner', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('when the avatar is dragged and let go', () => {
    it('should turn it the way the pointer goes, coast, stop, and count what it turned', async () => {
      const rotate = vi.fn()
      const turner = createAvatarTurner(rotate)
      turner.drag(200)
      await waitFor(() => expect(rotate).toHaveBeenCalled())
      await settled(rotate)
      expect(rotate.mock.calls.length).toBeGreaterThan(1)
      expect(rotate.mock.calls.every(([d]) => (d as number) < 0)).toBe(true)
      expect(turner.turned()).toBeCloseTo(sum(rotate.mock.calls))
    })
  })

  describe('when the screen has more pixels than CSS ones', () => {
    it('should count the drag in screen pixels, turning further', async () => {
      const turnBy = async (dpr: number): Promise<number> => {
        vi.stubGlobal('devicePixelRatio', dpr)
        const rotate = vi.fn()
        const turner = createAvatarTurner(rotate)
        turner.drag(100)
        await waitFor(() => expect(rotate).toHaveBeenCalled())
        await settled(rotate)
        return Math.abs(turner.turned())
      }
      expect(await turnBy(2)).toBeGreaterThan(await turnBy(1))
    })
  })

  describe('when the turner is stopped while the avatar coasts', () => {
    it('should turn it no further', async () => {
      const rotate = vi.fn()
      const turner = createAvatarTurner(rotate)
      turner.drag(400)
      await waitFor(() => expect(rotate).toHaveBeenCalled())
      turner.stop()
      const stopped = rotate.mock.calls.length
      await frame()
      await frame()
      expect(rotate).toHaveBeenCalledTimes(stopped)
    })
  })
})
