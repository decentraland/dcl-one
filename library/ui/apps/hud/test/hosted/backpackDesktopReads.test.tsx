import { act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Emote, SceneToPage, Wearable } from '@explorer-core/engine/protocol'
import { enterAsGuest, renderSession, type Harness } from '../harness'

// The desktop HUD: its window can't tell the page that the player came back (from buying on the web Shop, say), so an
// open Backpack reads again on its own, quietly, every 10 s, for five minutes from opening it or from the last touch.
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<typeof import('@hud-host')>()), isNativeHud: () => true }))

const QUERY = { page: 0, pageSize: 16 }
const HAT = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000c3:7'
const wearable = (urn: string): Wearable => ({ urn, name: urn, rarity: 'rare', category: 'hat', equipped: false })
const emote = (urn: string): Emote => ({ urn, name: urn, rarity: 'rare' })
const page = (h: Harness, urns: string[], failed = false): void =>
  act(() => h.driver.emit({ kind: 'catalogPage', catalog: 'wearables', items: urns.map(wearable), total: urns.length, failed, requestId: h.driver.last('catalogQuery')!.requestId! } as SceneToPage))
const emotes = (h: Harness, urns: string[], failed?: true): void => act(() => h.driver.emit({ kind: 'emotes', emotes: urns.map(emote), ...(failed ? { failed } : {}) }))
/** Answers the reads it just made, as nothing changed. */
const answered = (h: Harness): void => {
  page(h, [HAT])
  emotes(h, [])
}

async function opened(): Promise<Harness> {
  const h = renderSession()
  await enterAsGuest(h)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  act(() => h.session().backpack.toggle())
  h.driver.emit({ kind: 'wearables', equipped: [] })
  act(() => h.session().backpack.query(QUERY))
  answered(h)
  h.driver.clearSent()
  return h
}

const reads = (h: Harness) => ({ pages: h.driver.sentOf('catalogQuery').length, emotes: h.driver.sentOf('getEmotes').length })
const wait = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}
/** Each 10 s for `ms`, answering every read. */
const readOn = (h: Harness, ms: number): void => {
  for (let t = 0; t < ms; t += 10_000) {
    wait(10_000)
    if (h.driver.sentOf('catalogQuery').length > 0) answered(h)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the open Backpack on the desktop HUD', () => {
  it('reads again quietly every 10 s, the page and the emotes, and stops five minutes after it opened', async () => {
    const h = await opened()
    wait(9_999)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
    wait(1)
    expect(reads(h)).toEqual({ pages: 1, emotes: 1 })
    expect(h.driver.last('getEmotes')).toEqual({ kind: 'getEmotes', fresh: true })
    expect(h.session().backpack.loading).toBe(false)
    answered(h)
    readOn(h, 5 * 60_000)
    const last = reads(h).pages
    expect(last).toBe(29)
    readOn(h, 60_000)
    expect(reads(h).pages).toBe(last)
  })

  it('goes on for five minutes from the last touch', async () => {
    const h = await opened()
    readOn(h, 4 * 60_000)
    act(() => {
      window.dispatchEvent(new Event('pointerdown'))
    })
    readOn(h, 4 * 60_000)
    expect(reads(h).pages).toBe(48)
    // and when it had stopped, a touch starts it again
    readOn(h, 2 * 60_000)
    const stopped = reads(h).pages
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    })
    wait(10_000)
    expect(reads(h).pages).toBe(stopped + 1)
  })

  it('reads once at a time: none while the last read is unanswered', async () => {
    const h = await opened()
    wait(10_000)
    expect(reads(h).pages).toBe(1)
    wait(20_000)
    expect(reads(h).pages).toBe(1)
    answered(h)
    wait(10_000)
    expect(reads(h).pages).toBe(2)
  })

  it('waits longer after a read that failed, and back to 10 s once one answers', async () => {
    const h = await opened()
    wait(10_000)
    page(h, [], true)
    emotes(h, [])
    // the page shown stays
    expect(h.session().backpack.list.map((w) => w.urn)).toEqual([HAT])
    expect(h.session().backpack.failed).toBe(false)
    wait(10_000)
    expect(reads(h).pages).toBe(1)
    wait(10_000)
    expect(reads(h).pages).toBe(2)
    answered(h)
    wait(10_000)
    expect(reads(h).pages).toBe(3)
  })

  it('changes nothing on screen when a read brings nothing new', async () => {
    const h = await opened()
    const [list, emoteList] = [h.session().backpack.list, h.session().emotes.list]
    wait(10_000)
    answered(h)
    expect(h.session().backpack.list).toBe(list)
    expect(h.session().emotes.list).toBe(emoteList)
  })

  it('shows what a read brings', async () => {
    const h = await opened()
    wait(10_000)
    page(h, [HAT, `${HAT}0`])
    emotes(h, [])
    expect(h.session().backpack.list.map((w) => w.urn)).toEqual([HAT, `${HAT}0`])
  })

  it('reads nothing while the Backpack is closed', async () => {
    const h = await opened()
    act(() => h.session().backpack.toggle())
    wait(60_000)
    expect(reads(h)).toEqual({ pages: 0, emotes: 0 })
  })
})
