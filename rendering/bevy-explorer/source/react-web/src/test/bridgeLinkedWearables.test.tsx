import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SetAvatarData } from '@explorer-core/engine/generated'
import type { PageToScene, SceneToPage, Wearable } from '@explorer-core/engine/protocol'
import { BackpackPage } from '@hud/features/backpack/BackpackPage'
import { SessionProvider } from '@hud/features/session/SessionContext'
import { fakeProfileState, fakeSession } from '@hud/test/harness'
import type { Ctx } from '../../bridge-scene/src/bridge'

// The Backpack page on the bridge's real wearables, definitions and look: what it shows of a linked (third-party)
// wearable, and what closing it deploys.
const BODY = 'urn:decentraland:off-chain:base-avatars:BaseMale'
const LINKED_HAT = 'urn:decentraland:matic:collections-thirdparty:example-provider:caps:Red-Cap'
const WORN_HAT = `${LINKED_HAT}:mainnet:0x00000000000000000000000000000000000000aa:42`
const HAT = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000bb:1'
const SHIRT = 'urn:decentraland:matic:collections-v2:0x00000000000000000000000000000000000000cc:0'
const OLD_SHIRT = 'urn:decentraland:ethereum:collections-v1:example_launch:example_shirt'
const SHOES = 'urn:decentraland:off-chain:base-avatars:sneakers'
const CASED_SHOES = 'urn:decentraland:off-chain:base-avatars:Espadrilles'

const data = (category: string) => ({ category, representations: [{ bodyShapes: [BODY] }] })
const LISTED = [
  { id: HAT, name: 'Listed Hat', rarity: 'rare', data: data('hat') },
  { id: SHIRT, name: 'Listed Shirt', rarity: 'epic', data: data('upper_body') },
  { id: OLD_SHIRT, name: 'Old Shirt', rarity: 'epic', data: data('upper_body') },
  { id: SHOES, name: 'Sneakers', data: data('feet') },
  { id: CASED_SHOES, name: 'Espadrilles', data: data('feet') }
]
const linkedEntity = { pointers: [LINKED_HAT.toLowerCase()], metadata: { id: LINKED_HAT, name: 'Linked Cap', data: data('hat') } }

const owned = (urn: string, name: string, category: string, ...ids: string[]) => ({
  urn,
  name,
  category,
  individualData: ids.map((id) => ({ id })),
  entity: { metadata: { data: data(category) } }
})
const LINKED_CARD = owned(LINKED_HAT, 'Linked Cap', 'hat', WORN_HAT)
const TWO_NFTS_CARD = owned(LINKED_HAT, 'Linked Cap', 'hat', `${LINKED_HAT}:matic:0x00000000000000000000000000000000000000dd:1`, WORN_HAT)
const grey = { color: { r: 0.5, g: 0.5, b: 0.5 } }
// as the outfits route gives it: every wearable in lower case
const OUTFIT_HAT = WORN_HAT.toLowerCase()
const OUTFIT = { slot: 0, outfit: { bodyShape: BODY, eyes: grey, hair: grey, skin: grey, wearables: [OUTFIT_HAT], forceRender: [] } }
const HAT_CARD = owned(HAT, 'Listed Hat', 'hat', `${HAT}:7`)
const SHIRT_CARD = owned(SHIRT, 'Listed Shirt', 'upper_body', `${SHIRT}:8`)

type Player = { userId: string; avatar: { bodyShapeUrn: string }; wearables: string[]; emotes: string[]; forceRender: string[] }
let player: Player
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => player }))

const setAvatar = vi.fn<(look: SetAvatarData) => Promise<number>>()
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: { setAvatar: (look: SetAvatarData) => setAvatar(look) } }))
vi.mock('~system/RestrictedActions', () => ({ triggerEmote: async () => ({}) }))
vi.mock('../../bridge-scene/src/domains/profile', () => ({ readOwnedNames: async () => [] }))
vi.mock('../../bridge-scene/src/domains/avatarPreview', () => ({ captureAvatarThumbnail: async () => null, lookShown: async () => {} }))

let page: unknown[]
const getJson = vi.fn<(url: string) => Promise<unknown>>()
const signedBody = vi.fn<(url: string, method: string, body: { pointers: string[] }) => Promise<unknown>>()
vi.mock('../../bridge-scene/src/http', () => ({
  catalystBase: async () => 'https://catalyst.example',
  getJson: (url: string) => getJson(url),
  signedBody: (url: string, method: string, body: { pointers: string[] }) => signedBody(url, method, body)
}))

type Bridge = {
  ask: (msg: PageToScene) => Promise<void>
  equipped: () => Wearable[]
  /** The Backpack, opened on what the bridge last sent. */
  open: () => Promise<void>
  /** Closes the Backpack: the wearables it deploys. */
  close: () => Promise<string[] | undefined>
  changeAccount: () => void
  /** What a passport lists of someone's worn wearables. */
  passport: (urns: string[]) => Promise<Wearable[]>
}

// Fresh modules each time, as in a new session: no token and no definition is known yet.
async function startBridge(): Promise<Bridge> {
  vi.resetModules()
  const { registerWearables, resolveWearables, sendEquipped } = await import('../../bridge-scene/src/domains/wearables')
  const { registerCatalog } = await import('../../bridge-scene/src/domains/catalog')
  const { registerAvatarDraft } = await import('../../bridge-scene/src/domains/avatarDraft')
  const { registerOutfits } = await import('../../bridge-scene/src/domains/outfits')
  const { identity } = await import('../../bridge-scene/src/identity')
  const sent: SceneToPage[] = []
  const handlers = new Map<string, (msg: PageToScene) => void | Promise<void>>()
  const ctx = {
    send: (msg: SceneToPage) => sent.push(msg),
    on: (kind: string, handler: (msg: PageToScene) => void | Promise<void>) => handlers.set(kind, handler),
    push: () => {}
  } as unknown as Ctx
  registerWearables(ctx)
  registerCatalog(ctx)
  registerOutfits(ctx)
  registerAvatarDraft(ctx, async () => await sendEquipped(ctx))
  identity.observe(player.userId)
  const ask = async (msg: PageToScene): Promise<void> => await handlers.get(msg.kind)?.(msg)
  const last = <K extends SceneToPage['kind']>(kind: K) => sent.filter((m): m is Extract<SceneToPage, { kind: K }> => m.kind === kind).at(-1)
  const equipped = (): Wearable[] => last('wearables')?.equipped ?? []
  return {
    ask,
    equipped,
    open: async () => {
      cleanup()
      await ask({ kind: 'getWearables' })
      await ask({ kind: 'catalogQuery', catalog: 'wearables', page: 0, pageSize: 16, requestId: 1 })
      const list = (last('catalogPage')?.items ?? []) as Wearable[]
      const equip = (urns: string[]): void => void ask({ kind: 'equip', urns })
      render(
        <SessionProvider value={fakeSession()}>
          <BackpackPage
            backpack={{ ...fakeSession().backpack, open: true, list, total: list.length, equipped: equipped(), equip }}
            emotes={fakeSession().emotes}
            profile={fakeProfileState()}
            onNavigate={vi.fn()}
            setEngineViewport={vi.fn()}
          />
        </SessionProvider>
      )
    },
    close: async () => {
      await ask({ kind: 'commitAvatar' })
      return setAvatar.mock.lastCall?.[0].equip?.wearableUrns
    },
    changeAccount: () => {
      identity.observe('0xother')
      identity.observe(player.userId)
    },
    passport: async (urns) => await resolveWearables(urns, { dropFailed: true })
  }
}

describe('a linked wearable in the Backpack', () => {
  let bridge: Bridge

  beforeEach(() => {
    player = { userId: '0xme', avatar: { bodyShapeUrn: BODY }, wearables: [WORN_HAT, SHOES], emotes: [], forceRender: [] }
    page = []
    // the engine puts the deployed look on the player
    setAvatar.mockImplementation(async (look) => {
      player = { ...player, wearables: look.equip?.wearableUrns ?? player.wearables }
      return 1
    })
    getJson.mockImplementation(async (url) => {
      if (url.includes('/explorer/')) return { elements: page, totalAmount: page.length }
      if (url.includes('/outfits/')) return { metadata: { outfits: [OUTFIT], namesForExtraSlots: [] } }
      // as the lambdas do: found in any case, answered with the item's own spelling
      const asked = new URL(url).searchParams.getAll('wearableId').map((u) => u.toLowerCase())
      return { wearables: LISTED.filter((d) => asked.includes(d.id.toLowerCase())) }
    })
    signedBody.mockImplementation(async (_url, _method, { pointers }) => [linkedEntity].filter((e) => pointers.includes(e.pointers[0])))
  })

  afterEach(() => {
    setAvatar.mockReset()
    getJson.mockReset()
    signedBody.mockReset()
    vi.restoreAllMocks()
  })

  describe('when it is worn since an earlier session', () => {
    beforeEach(async () => {
      bridge = await startBridge()
    })

    it('should be equipped under the urn its card has, with its own name, category and picture', async () => {
      await bridge.open()
      expect(bridge.equipped()).toContainEqual(
        expect.objectContaining({
          urn: LINKED_HAT,
          name: 'Linked Cap',
          category: 'hat',
          bodyShapes: [BODY],
          thumbnail: `https://catalyst.example/lambdas/collections/contents/${LINKED_HAT}/thumbnail`
        })
      )
    })

    it('should ask the content server for it once, and never the lambdas', async () => {
      await bridge.open()
      await bridge.open()
      expect(signedBody.mock.calls).toEqual([['https://catalyst.example/content/entities/active', 'POST', { pointers: [LINKED_HAT.toLowerCase()] }]])
      expect(getJson.mock.calls.filter(([url]) => url.includes('thirdparty'))).toEqual([])
    })

    describe('and its card is on the open page', () => {
      beforeEach(async () => {
        page = [LINKED_CARD]
        await bridge.open()
      })

      it('should leave the deployed profile once it is taken off', async () => {
        await userEvent.click(screen.getByRole('button', { name: 'UNEQUIP' }))
        expect(await bridge.close()).toEqual([SHOES])
      })
    })

    describe('and its card lists another NFT of the player first', () => {
      beforeEach(async () => {
        page = [TWO_NFTS_CARD, SHIRT_CARD]
        await bridge.open()
      })

      it('should be deployed with the NFT it is worn with after an item of another category is put on', async () => {
        await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
        expect(await bridge.close()).toEqual([WORN_HAT, SHOES, `${SHIRT}:8`])
      })
    })

    describe('and it has no model for the body shape', () => {
      it('should leave the deployed profile when the Backpack closes with a change', async () => {
        const data = { category: 'hat', representations: [{ bodyShapes: ['urn:decentraland:off-chain:base-avatars:BaseFemale'] }] }
        signedBody.mockResolvedValueOnce([{ ...linkedEntity, metadata: { ...linkedEntity.metadata, data } }])
        page = [SHIRT_CARD]
        await bridge.open()
        await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
        expect(await bridge.close()).toEqual([SHOES, `${SHIRT}:8`])
      })
    })

    describe('and its card is on another page', () => {
      it('should leave the deployed profile once its slot is emptied', async () => {
        await bridge.open()
        await userEvent.click(screen.getByRole('button', { name: 'Unequip Hat' }))
        expect(await bridge.close()).toEqual([SHOES])
      })

      it('should be replaced by another item of its category', async () => {
        page = [HAT_CARD]
        await bridge.open()
        await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
        expect(await bridge.close()).toEqual([SHOES, `${HAT}:7`])
      })

      it('should be deployed with its token after an item of another category is put on', async () => {
        page = [SHIRT_CARD]
        await bridge.open()
        await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
        expect(await bridge.close()).toEqual([WORN_HAT, SHOES, `${SHIRT}:8`])
      })

      it('should be deployed with its token when the tokens seen so far were forgotten', async () => {
        page = [SHIRT_CARD]
        await bridge.open()
        bridge.changeAccount()
        await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
        expect((await bridge.close())?.[0]).toBe(WORN_HAT)
      })
    })
  })

  describe('when it is put on and taken off in the same session', () => {
    beforeEach(async () => {
      player.wearables = [SHOES]
      page = [LINKED_CARD]
      bridge = await startBridge()
      await bridge.open()
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
    })

    it('should be deployed with its token', async () => {
      expect(await bridge.close()).toEqual([SHOES, WORN_HAT])
    })

    it('should be gone after the equipped set is read again and it is taken off', async () => {
      await bridge.close()
      await bridge.open()
      await userEvent.click(screen.getByRole('button', { name: 'UNEQUIP' }))
      expect(await bridge.close()).toEqual([SHOES])
    })
  })

  describe('when a saved outfit that has it is put on', () => {
    beforeEach(async () => {
      player.wearables = [SHOES]
      page = [SHIRT_CARD]
      bridge = await startBridge()
      await bridge.ask({ kind: 'equipOutfit', slot: 0 })
      await bridge.open()
    })

    it('should be deployed with its token after an item of another category is put on', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect(await bridge.close()).toEqual([OUTFIT_HAT, `${SHIRT}:8`])
    })

    it('should leave the deployed profile once its slot is emptied', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Unequip Hat' }))
      expect(await bridge.close()).toEqual([])
    })
  })

  describe.each<[string, () => Promise<unknown>]>([
    ['does not know it', async () => []],
    ['cannot be read', async () => await Promise.reject(new Error('content server down'))]
  ])('when the content server %s', (_answer, read) => {
    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      signedBody.mockImplementation(read)
      page = [SHIRT_CARD]
      bridge = await startBridge()
      await bridge.open()
    })

    it('should stay in the equipped set without a category', () => {
      expect(bridge.equipped()).toContainEqual(expect.objectContaining({ urn: LINKED_HAT, category: 'unknown' }))
    })

    it('should be deployed with its token after another item is put on', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect(await bridge.close()).toEqual([WORN_HAT, SHOES, `${SHIRT}:8`])
    })
  })

  describe('when another player wears it', () => {
    beforeEach(async () => {
      bridge = await startBridge()
    })

    it("should be in their passport's list with its name and category", async () => {
      expect((await bridge.passport([WORN_HAT, `${SHIRT}:9`])).map((w) => [w.name, w.category])).toEqual([
        ['Linked Cap', 'hat'],
        ['Listed Shirt', 'upper_body']
      ])
    })

    it("should alone be left out of their passport's list while the content server cannot be read", async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      signedBody.mockRejectedValueOnce(new Error('content server down'))
      expect((await bridge.passport([WORN_HAT, `${SHIRT}:9`])).map((w) => w.urn)).toEqual([SHIRT])
    })
  })

  describe('when only collection and base items are worn', () => {
    beforeEach(async () => {
      player.wearables = [`${OLD_SHIRT}:5`, `${HAT}:7`, SHOES]
      page = [LINKED_CARD]
      bridge = await startBridge()
      await bridge.open()
    })

    it('should send the equipped set by item urn and not ask the content server', () => {
      expect([bridge.equipped().map((w) => w.urn), signedBody.mock.calls]).toEqual([[BODY, OLD_SHIRT, HAT, SHOES], []])
    })

    it('should replace the worn item of its category and keep the tokens of the others', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect(await bridge.close()).toEqual([`${OLD_SHIRT}:5`, SHOES, WORN_HAT])
    })
  })

  describe('when a base item is worn under a lower-case spelling of its urn', () => {
    beforeEach(async () => {
      player.wearables = [CASED_SHOES.toLowerCase()]
      bridge = await startBridge()
    })

    it('should be equipped under the urn its card has, in its own category', async () => {
      await bridge.open()
      expect(bridge.equipped()).toContainEqual(expect.objectContaining({ urn: CASED_SHOES, name: 'Espadrilles', category: 'feet' }))
    })

    it('should leave the deployed profile once it is taken off its card', async () => {
      page = [{ ...owned(CASED_SHOES, 'Espadrilles', 'feet'), individualData: undefined }]
      await bridge.open()
      await userEvent.click(screen.getByRole('button', { name: 'UNEQUIP' }))
      expect(await bridge.close()).toEqual([])
    })

    it('should be replaced by another item of its category', async () => {
      page = [owned(SHOES, 'Sneakers', 'feet')]
      await bridge.open()
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect(await bridge.close()).toEqual([SHOES])
    })
  })

  describe('when a base item is worn twice, under two spellings of its urn', () => {
    beforeEach(async () => {
      player.wearables = [CASED_SHOES.toLowerCase(), CASED_SHOES]
      page = [HAT_CARD]
      bridge = await startBridge()
      await bridge.open()
    })

    it('should be equipped once', () => {
      expect(bridge.equipped().filter((w) => w.category === 'feet').map((w) => w.urn)).toEqual([CASED_SHOES])
    })

    it('should be deployed once after an item of another category is put on', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'EQUIP' }))
      expect(await bridge.close()).toEqual([CASED_SHOES, `${HAT}:7`])
    })
  })

  describe('when a linked item from a saved outfit has its card on the open page', () => {
    it('should be equipped under the urn its card has', async () => {
      page = [LINKED_CARD]
      bridge = await startBridge()
      await bridge.ask({ kind: 'equipOutfit', slot: 0 })
      await bridge.open()
      expect(bridge.equipped().map((w) => w.urn)).toContain(LINKED_HAT)
    })

    it('should leave the deployed profile once it is taken off its card', async () => {
      player.wearables = [SHOES]
      page = [LINKED_CARD]
      bridge = await startBridge()
      await bridge.ask({ kind: 'equipOutfit', slot: 0 })
      await bridge.open()
      await userEvent.click(screen.getByRole('button', { name: 'UNEQUIP' }))
      expect(await bridge.close()).toEqual([])
    })
  })
})
