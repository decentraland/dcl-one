import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startMockBridge } from '../engine/mockBridge'
import { bridgeChannelName, type OutfitsMessage, type PageToScene, type SceneToPage } from '../engine/protocol'

type Wearables = Extract<SceneToPage, { kind: 'wearables' }>

describe('the mock bridge saving while an outfit is on preview', () => {
  let stop: () => void
  let channel: BroadcastChannel
  let url: string
  const heard: SceneToPage[] = []
  const send = (msg: PageToScene): void => channel.postMessage({ to: 'scene', msg })
  const looks = (): string[][] =>
    heard.filter((m): m is Wearables => m.kind === 'wearables').map((m) => m.equipped.map((w) => w.urn).sort())
  const saved = (slot: number): string[] | undefined =>
    heard
      .filter((m): m is OutfitsMessage => m.kind === 'outfits')
      .at(-1)
      ?.metadata.outfits.find((o) => o.slot === slot)
      ?.outfit.wearables.slice()
      .sort()
  const nextLook = async (msg: PageToScene): Promise<string[]> => {
    const count = looks().length
    send(msg)
    await vi.waitFor(() => expect(looks()).toHaveLength(count + 1), { timeout: 3000 })
    return looks().at(-1)!
  }

  beforeEach(() => {
    url = location.href
    history.replaceState(null, '', '?mock=1')
    stop = startMockBridge({ hasPreviousLogin: true, latency: 0 })
    channel = new BroadcastChannel(bridgeChannelName())
    channel.onmessage = (event: MessageEvent<{ to: string; msg: SceneToPage }>) => {
      if (event.data.to === 'page') heard.push(event.data.msg)
    }
  })

  afterEach(() => {
    channel.close()
    stop()
    heard.length = 0
    history.replaceState(null, '', url)
  })

  it('should save the look from before the preview', async () => {
    send({ kind: 'saveOutfit', slot: 6 })
    await vi.waitFor(() => expect(saved(6)).toBeDefined(), { timeout: 3000 })
    const own = saved(6)

    const previewed = await nextLook({ kind: 'previewOutfit', slot: 0 })
    expect(previewed).not.toEqual(own)

    send({ kind: 'saveOutfit', slot: 7 })
    await vi.waitFor(() => expect(saved(7)).toBeDefined(), { timeout: 3000 })
    expect(saved(7)).toEqual(own)
  })

  it('should save a look rolled between two previews', async () => {
    await nextLook({ kind: 'previewOutfit', slot: 0 })
    const rolled = await nextLook({ kind: 'randomizeOutfit' })
    await nextLook({ kind: 'previewOutfit', slot: 2 })

    send({ kind: 'saveOutfit', slot: 7 })
    await vi.waitFor(() => expect(saved(7)).toBeDefined(), { timeout: 3000 })
    expect(saved(7)).toEqual(rolled)
  })
})
