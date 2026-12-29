// Builder-collection preview: a session launched with `--self-preview-builder-collections` lists a
// collection's unpublished items, which the HUD's bridge reads from the builder service and the
// engine reads the files of under a grant it signs itself. Not an explorer-automation fixture:
// Unity's creator preview has no test.
//
// | Scenario                                                                              | Class            |
// | a draft wearable shows first in its grid and a draft emote is listed                  | New, native only |
// | a collection that answers 403 adds a line to the notice; the other one loads          | New, native only |
// | an equipped draft renders, and a read refused as expired is followed by a new token   | New, native only |
// | an equipped draft edited in the builder reloads, and one deleted comes off the avatar  | New, native only |
// | a read refused as invalid is signed once more, then fails as unreachable              | New, native only |
//
// The builder is `driver/builder-stub.ts` on loopback (`--builder-api`), the one overridden
// builder the engine signs a grant for. On the web a service override stops the boot at the
// launch gate before the console is up: these are todos there.
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before } from 'node:test'
import { readTarget, spec, until, type AvatarReport } from '../driver/index.ts'
import { hashOf, serveBuilderStub, stubEmote, stubWearable, type BuilderStub } from '../driver/builder-stub.ts'
import { SCENES_DIR } from '../driver/paths.ts'
import {
  EQUIP_TIMEOUT_MS,
  PREVIEW_NOTICE,
  commitBackpack,
  emoteCards,
  equipCard,
  hoverCard,
  sameUrn,
  startLook,
  waitForCards,
  waitForPlayer,
  wearableCards
} from './backpack.ts'

const scenario = spec(import.meta.url)

const STUB_PORT = Number(process.env.DCL_E2E_BUILDER_PORT ?? 18746)
const native = readTarget().transport === 'native'
const WEB_TODO = { todo: 'web: a loopback service override stops at the launch gate' }

const OPEN = '0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
const REFUSED = '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d'
const HAT = '11111111-2222-4333-8444-555555555555'
const DANCE = '66666666-7777-4888-9999-aaaaaaaaaaaa'
const HAT_URN = `urn:decentraland:off-chain:builder-preview:${HAT}`
const HAT_NAME = 'E2E Draft Hat'
const DANCE_NAME = 'E2E Draft Dance'

const models = path.join(SCENES_DIR, 'gltf', 'assets', 'sdk7-models')
const animations = path.join(SCENES_DIR, 'avatar-shape', 'assets', 'Models')

function session(collections: string[]) {
  return {
    session: {
      nativeArgs: ['--builder-api', `http://127.0.0.1:${STUB_PORT}`],
      launch: { selfPreviewBuilderCollections: collections.join(','), forceOpenBackpack: true as const }
    },
    noEscape: true,
    timeoutMs: 240_000,
    // each scenario starts from a fresh client with the Backpack open and nothing of its drafts on
    closeSession: true
  }
}

const hat = () => stubWearable(HAT, HAT_NAME, path.join(models, 'avocado.glb'))
const dance = () => stubEmote(DANCE, DANCE_NAME, path.join(animations, 'Top_Seller_emote.glb'))

let stub: BuilderStub | undefined
before(async () => {
  if (!native) return
  stub = await serveBuilderStub(STUB_PORT)
  stub.collection(OPEN, [hat(), dance()])
  stub.collection(REFUSED, 403)
})
after(async () => {
  await stub?.close()
})

scenario(
  'a draft wearable shows first in its grid and a draft emote is listed',
  async ({ explorer }) => {
    const wearables = await waitForCards(explorer, wearableCards)
    assert.equal(wearables[0]?.name, HAT_NAME, `the draft should lead the grid: ${wearables.map((c) => c.name).join(', ')}`)
    // the Backpack is already open, and its key would close it
    await explorer.hud.click({ name: 'Emotes', role: 'button' })
    const emotes = await waitForCards(explorer, emoteCards)
    assert.ok(
      emotes.some((card) => card.name === DANCE_NAME),
      `the draft emote should be listed: ${emotes.map((c) => c.name).join(', ')}`
    )
    assert.ok(stub)
    const reads = stub.requests.filter((r) => r.path.startsWith('/v1/collections/'))
    assert.ok(reads.some((r) => r.path.endsWith('/preview-access')), 'the engine should check access before it signs')
    assert.ok(reads.length > 0 && reads.every((r) => r.signed), 'the listing and the access check should be signed')
  },
  native ? session([OPEN]) : WEB_TODO
)

scenario(
  'a collection that answers 403 adds a line to the notice and the other one loads',
  async ({ explorer }) => {
    const wearables = await waitForCards(explorer, wearableCards)
    assert.equal(wearables[0]?.name, HAT_NAME)
    const notice = await until(
      () => explorer.hud.text(PREVIEW_NOTICE),
      (text) => /could not be loaded/.test(text),
      { timeoutMs: 30_000, what: 'the notice to name the refused collection' }
    )
    assert.match(notice, /A collection could not be loaded: your account has no access to it\./)
  },
  native ? session([REFUSED, OPEN]) : WEB_TODO
)

// a token's alphabet at a token's length: no reply to a tester may hold one
const TOKEN_LIKE = /[A-Za-z0-9_-]{200,}/

scenario(
  'an equipped draft renders, and a read refused as expired is followed by a new token',
  async ({ explorer }) => {
    assert.ok(stub)
    const before = stub.tokens.get(OPEN)?.size ?? 0
    stub.refuseGrants('expired')
    const [card] = await waitForCards(explorer, wearableCards)
    assert.equal(card?.name, HAT_NAME)
    const start = await startLook(explorer)
    await equipCard(explorer, card)
    await commitBackpack(explorer, start, `equipping the draft "${HAT_NAME}"`)
    await waitForPlayer(
      explorer,
      (avatar) => avatar.rendered?.processed === true && avatar.rendered.wearables.some((wearable) => sameUrn(wearable.urn, HAT_URN)),
      EQUIP_TIMEOUT_MS * 8,
      `the engine to render ${HAT_URN}`
    )
    assert.ok((stub.tokens.get(OPEN)?.size ?? 0) - before >= 2, 'the refused read should have led to a new token')
    const state = await explorer.json<{ privateReads: [number, number]; collections: Array<[string, string, number]> }>('/self_preview_state')
    assert.ok(state.privateReads[1] >= 1, 'the refused read should be counted')
    assert.deepEqual(state.collections, [[OPEN, 'registered', 2]])
    assert.doesNotMatch(JSON.stringify(state), TOKEN_LIKE, 'the state should hold no grant')
  },
  native ? session([OPEN]) : WEB_TODO
)

// the bridge lists a collection every 10 s and waits for a second sighting of a new file
const REFRESH_TIMEOUT_MS = 90_000

scenario(
  'an equipped draft edited in the builder reloads, and one deleted comes off the avatar',
  async ({ explorer }) => {
    assert.ok(stub)
    const [card] = await waitForCards(explorer, wearableCards)
    assert.equal(card?.name, HAT_NAME)
    const start = await startLook(explorer)
    await equipCard(explorer, card)
    await commitBackpack(explorer, start, `equipping the draft "${HAT_NAME}"`)
    const wearing = (avatar: AvatarReport): boolean =>
      avatar.rendered?.processed === true && avatar.rendered.wearables.some((wearable) => sameUrn(wearable.urn, HAT_URN))
    await waitForPlayer(explorer, wearing, EQUIP_TIMEOUT_MS * 8, `the engine to render ${HAT_URN}`)

    const edited = stubWearable(HAT, HAT_NAME, path.join(models, 'WoodRoundTable_01.glb'))
    const editedModel = hashOf(edited.files['model.glb'] ?? Buffer.alloc(0))
    try {
      stub.collection(OPEN, [edited, dance()])
      await until(
        async () => ({ served: stub?.servedHashes.has(editedModel) ?? false, state: await explorer.json<{ draftUpdates: number }>('/self_preview_state') }),
        ({ served, state }) => served && state.draftUpdates >= 1,
        { timeoutMs: REFRESH_TIMEOUT_MS, what: 'the edited model to be read under a new hash' }
      )

      stub.collection(OPEN, [dance()])
      await waitForPlayer(
        explorer,
        (avatar) => avatar.rendered?.processed === true && !avatar.rendered.wearables.some((wearable) => sameUrn(wearable.urn, HAT_URN)),
        REFRESH_TIMEOUT_MS,
        `the deleted ${HAT_URN} to come off the avatar`
      )
      const state = await explorer.json<{ draftUpdates: number; collections: Array<[string, string, number]> }>('/self_preview_state')
      assert.deepEqual(state.collections, [[OPEN, 'registered', 1]])
      assert.ok(state.draftUpdates >= 2, `the edit and the removal should be counted: ${state.draftUpdates}`)
    } finally {
      stub.collection(OPEN, [hat(), dance()])
    }
  },
  native ? session([OPEN]) : WEB_TODO
)

scenario(
  'a read refused as invalid is signed once more, then fails as unreachable',
  async ({ explorer }) => {
    assert.ok(stub)
    const before = stub.tokens.get(OPEN)?.size ?? 0
    stub.refuseGrants('invalid')
    const [card] = await waitForCards(explorer, wearableCards)
    assert.equal(card?.name, HAT_NAME)
    // equipping reads the file at once, and the failed collection's card may leave before it flips,
    // so the notice is awaited with the Backpack still open, where it shows
    const { action } = await hoverCard(explorer, card)
    assert.equal(action?.label, 'EQUIP')
    await explorer.hud.click(action.selector)
    // the bridge loads the collection again only 30 s later, so the failure holds meanwhile
    await until(
      () => explorer.hud.text(PREVIEW_NOTICE),
      (text) => /the Builder could not be reached/.test(text),
      { timeoutMs: 60_000, what: 'the notice to say the Builder could not be reached' }
    )
    assert.ok((stub.tokens.get(OPEN)?.size ?? 0) - before >= 2, 'an invalid grant should be signed once more')
    const state = await explorer.json<{ collections: Array<[string, string, number]> }>('/self_preview_state')
    assert.equal(state.collections[0]?.[1], 'failed:unavailable')
    assert.doesNotMatch(JSON.stringify(state), TOKEN_LIKE, 'the state should hold no grant')
  },
  native ? session([OPEN]) : WEB_TODO
)
