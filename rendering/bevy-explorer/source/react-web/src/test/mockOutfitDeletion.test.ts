import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startMockBridge } from '@explorer-core/engine/mockBridge'
import { bridgeChannelName, type OutfitsMessage, type PageToScene, type SceneToPage } from '@explorer-core/engine/protocol'

describe('the mock bridge after losing the last NAME', () => {
  let stop: () => void
  let channel: BroadcastChannel
  let url: string
  const heard: SceneToPage[] = []
  const send = (msg: PageToScene): void => channel.postMessage({ to: 'scene', msg })
  const outfits = (): OutfitsMessage[] => heard.filter((m) => m.kind === 'outfits')
  const slots = (): number[] => outfits().at(-1)?.metadata.outfits.map((o) => o.slot) ?? []

  beforeEach(async () => {
    url = location.href
    history.replaceState(null, '', '?mock=1')
    stop = startMockBridge({ hasPreviousLogin: true, latency: 0 })
    channel = new BroadcastChannel(bridgeChannelName())
    channel.onmessage = (event: MessageEvent<{ to: string; msg: SceneToPage }>) => {
      if (event.data.to === 'page') heard.push(event.data.msg)
    }
    send({ kind: 'saveOutfit', slot: 6 })
    send({ kind: 'saveOutfit', slot: 8 })
    await vi.waitFor(() => expect(outfits()).toHaveLength(2), { timeout: 3000 })
    heard.length = 0
    history.replaceState(null, '', '?mock=1&mocknoname=1')
  })

  afterEach(() => {
    channel.close()
    stop()
    heard.length = 0
    history.replaceState(null, '', url)
  })

  it('should keep both outfits until the player confirms the row', async () => {
    send({ kind: 'deleteOutfit', slot: 6 })
    await vi.waitFor(() => expect(outfits()).toHaveLength(1), { timeout: 3000 })
    expect(heard).toContainEqual({ kind: 'ownedNames', names: [] })
    expect(outfits()[0]?.needsRowConfirmation).toBe(true)
    expect(slots()).toEqual([0, 2, 6, 8])

    send({ kind: 'deleteOutfit', slot: 6, clearExtraSlots: true })
    await vi.waitFor(() => expect(outfits()).toHaveLength(2), { timeout: 3000 })
    expect(slots()).toEqual([0, 2])
  })

  it('should ignore a row confirmation for a missing target', async () => {
    send({ kind: 'deleteOutfit', slot: 7, clearExtraSlots: true })
    await vi.waitFor(() => expect(outfits()).toHaveLength(1), { timeout: 3000 })
    expect(slots()).toEqual([0, 2, 6, 8])
  })
})
