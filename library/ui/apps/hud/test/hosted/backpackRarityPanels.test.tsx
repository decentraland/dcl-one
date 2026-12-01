import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import { fakeProfileState, fakeSession } from '../harness'

// Each Image the page creates, by the src it asks for.
const requested: string[] = []

class RecordingImage {
  decoding = ''
  set src(value: string) {
    requested.push(value)
  }
}

const RARITIES = [null, 'base', 'common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic', 'unique', 'exotic']

// A fresh page and design module for each case, so no earlier case has fetched the panels already.
async function load() {
  vi.resetModules()
  const { BackpackPage } = await import('../../features/backpack/BackpackPage')
  const { rarityPanel } = await import('../../design')
  const open = (): void => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, list: [], total: 0 }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
  }
  return { open, panels: RARITIES.map(rarityPanel) }
}

describe('the detail panel art', () => {
  beforeEach(() => {
    requested.length = 0
    vi.stubGlobal('Image', RecordingImage)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('when the Backpack opens', () => {
    it('should fetch the panel of every rarity and the empty one ahead of any item', async () => {
      const { open, panels } = await load()
      open()
      expect([...requested].sort()).toEqual([...panels].sort())
    })
  })

  describe('when the Backpack opens again', () => {
    it('should not fetch the panels again', async () => {
      const { open, panels } = await load()
      open()
      open()
      expect(requested).toHaveLength(panels.length)
    })
  })
})
