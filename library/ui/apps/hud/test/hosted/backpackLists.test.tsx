import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from '@testing-library/react'
import type { SceneToPage } from '@explorer-core/engine/protocol'
import { BRIDGE_CALL_TIMEOUT_MS } from '../../features/session/useEngineSession'
import { renderSession, enterAsGuest, type Harness } from '../harness'

// The Backpack's emotes and saved outfits: a read that failed is told apart from an empty list, and can be repeated.
const emotesOf = (h: Harness) => {
  const { loading, failed, retry } = h.session().emotes
  return { loading, failed, retry: retry! }
}
const outfitsOf = (h: Harness) => {
  const { outfitsLoaded, outfitsFailed, retryOutfits } = h.session().backpack
  return { loading: !outfitsLoaded && !outfitsFailed, failed: outfitsFailed, retry: retryOutfits! }
}
const outfits = (failed?: true): SceneToPage => ({ kind: 'outfits', metadata: { outfits: [], namesForExtraSlots: [] }, failed })
const emotes = (failed?: true): SceneToPage => ({ kind: 'emotes', emotes: [], failed })

describe.each([
  { name: 'emotes', request: 'getEmotes' as const, read: emotesOf, answer: emotes },
  { name: 'saved outfits', request: 'getOutfits' as const, read: outfitsOf, answer: outfits }
])('the $name of the Backpack', ({ request, read, answer }) => {
  const opened = async (): Promise<Harness> => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    expect(read(h)).toMatchObject({ loading: true, failed: false })
    return h
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('an empty list is not a failure, and is not asked for again', async () => {
    const h = await opened()
    h.driver.emit(answer())
    expect(read(h)).toMatchObject({ loading: false, failed: false })
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf(request)).toHaveLength(1)
  })

  it.each([
    ['a read marked as failed', answer(true)],
    ['a request that failed', { kind: 'requestFailed', request, error: 'down' } as SceneToPage]
  ])('%s shows as failed until Retry brings the list', async (_name, failure) => {
    const h = await opened()
    h.driver.emit(failure)
    expect(read(h)).toMatchObject({ loading: false, failed: true })
    act(() => read(h).retry())
    expect(h.driver.sentOf(request)).toHaveLength(2)
    expect(read(h)).toMatchObject({ loading: true, failed: false })
    h.driver.emit(answer())
    expect(read(h)).toMatchObject({ loading: false, failed: false })
  })

  it('opening the Backpack again after a failure asks again', async () => {
    const h = await opened()
    h.driver.emit(answer(true))
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf(request)).toHaveLength(2)
  })

  it('a read nobody answers fails after the time a bridge call has', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => h.session().backpack.toggle())
    act(() => vi.advanceTimersByTime(BRIDGE_CALL_TIMEOUT_MS))
    expect(read(h)).toMatchObject({ loading: false, failed: true })
  })

  it('a sign-out forgets the failure', async () => {
    const h = await opened()
    h.driver.emit(answer(true))
    act(() => h.session().logout())
    expect(read(h).failed).toBe(false)
  })
})

it('a sign-out forgets that the saved outfits were read', async () => {
  const h = renderSession()
  await enterAsGuest(h)
  h.driver.emit(outfits())
  expect(h.session().backpack.outfitsLoaded).toBe(true)
  act(() => h.session().logout())
  expect(h.session().backpack.outfitsLoaded).toBe(false)
})
