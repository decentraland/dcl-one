import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HASH,
  linkedCollection,
  linkedItem,
  publishedCollection,
  publishedItem,
  thirdParty,
  type RemoteCollectionRow,
  type RemoteItemRow
} from './fixtures'
import { launchApp, type App, type LaunchOptions } from './helpers/app'
import { waitForTestId, waitForText } from './helpers/dom'
import { TEST_ADDRESS } from './helpers/session'

let app: App | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

const CREATOR = '0x' + '44'.repeat(20)
const APPROVED = 'bafyapproved'
/** In no fake storage unless a test adds it: the Builder answers 404 to who can't read it. */
const UNSENT = 'bafyunsent'
const MALE = 'urn:decentraland:off-chain:base-avatars:BaseMale'
const FEMALE = 'urn:decentraland:off-chain:base-avatars:BaseFemale'

const edited = {
  name: 'Corsair Hat',
  eth_address: CREATOR,
  has_unsent_files: true,
  contents: { 'male/hat.glb': UNSENT, 'female/hat.glb': UNSENT, 'thumbnail.png': HASH.thumbnail }
}

/** The approved version the content server holds, under its old name. */
const entityOf = (item: RemoteItemRow) => ({
  version: 'v3',
  id: 'bafyentity',
  type: 'wearable',
  pointers: [item.urn!.toLowerCase()],
  timestamp: 1,
  content: [
    { file: 'approved.glb', hash: APPROVED },
    { file: 'thumbnail.png', hash: 'bafyoldthumb' }
  ],
  metadata: {
    id: item.urn,
    name: 'Pirate Hat',
    description: '',
    data: {
      ...item.data,
      representations: [
        {
          bodyShapes: [MALE, FEMALE],
          mainFile: 'approved.glb',
          contents: ['approved.glb'],
          overrideHides: [],
          overrideReplaces: []
        }
      ]
    }
  }
})

type Subject = { collection: RemoteCollectionRow; item: RemoteItemRow; builder: LaunchOptions['builder'] }

function standard(overrides: Partial<RemoteItemRow> = {}, roles: Partial<RemoteCollectionRow> = {}): Subject {
  const collection = publishedCollection({ eth_address: CREATOR, ...roles })
  const item = publishedItem(collection, 0, { ...edited, ...overrides })
  return { collection, item, builder: { collections: [collection], items: [item] } }
}

function linked(overrides: Partial<RemoteItemRow> = {}, managers = [CREATOR]): Subject {
  const collection = linkedCollection({ name: 'Brand X Hats' })
  const item = linkedItem(collection, 0, { ...edited, is_published: true, is_approved: true, ...overrides })
  return {
    collection,
    item,
    builder: { collections: [collection], items: [item], thirdParties: [thirdParty({ managers })] }
  }
}

const committee = (subject: Subject): Subject => ({
  ...subject,
  builder: { ...subject.builder, committee: [TEST_ADDRESS] }
})

/** Opens the item, and gives every definition its preview frames were sent and every file hash the page asked for. */
async function open(subject: Subject, options: LaunchOptions = {}) {
  app = await launchApp({
    path: `/collections/editor?collection=${subject.collection.id}&item=${subject.item.id}`,
    builder: subject.builder,
    ...options
  })
  const { page } = app
  const requested: string[] = []
  page.on('request', request => requested.push(request.url()))
  const sent: string[] = []
  await page.exposeFunction('__e2ePreviewUpdate', (text: string) => void sent.push(text))
  await page.addInitScript(`window.addEventListener('message', function (event) {
    if (!event.data || event.data.type !== 'update') return;
    var options = event.data.payload.options || {};
    window.__e2ePreviewUpdate((options.base64s || []).map(atob).join() + Object.keys((options.blobs || [])[0] || {}));
  })`)
  await page.reload()
  await waitForText(page, 'Corsair Hat', 45_000)
  return { page, requested, sent }
}

async function capture(name: string) {
  const dir = process.env.E2E_CAPTURES
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await app!.page.screenshot({ path: join(dir, `${name}.png`) })
}

const READERS: Array<[string, () => Subject]> = [
  ['a curator', () => committee(standard())],
  ['a minter', () => standard({}, { minters: [TEST_ADDRESS] })],
  ['someone with no role', () => standard()],
  ['a curator, linked', () => committee(linked())],
  ['someone with no role, linked', () => linked()]
]

describe('an item with files its creator has not sent to review', () => {
  it.each(READERS)('shows %s the approved model under the latest text, and never asks for the unsent one', async (who, subject) => {
    const shown = subject()
    const { page, requested, sent } = await open(shown, { data: { catalystEntities: [entityOf(shown.item)] } })
    await expect.poll(() => sent.some(text => text.includes(`/content/contents/${APPROVED}`)), { timeout: 30_000 }).toBe(true)
    await capture(`approved-model-${who.replace(/\W+/g, '-')}`)
    expect(await page.$('[data-testid="editor-preview"]')).toBeNull()
    expect(sent.join()).not.toContain(UNSENT)
    expect(requested.filter(url => url.includes(UNSENT))).toEqual([])
  })

  it.each(READERS)('tells %s the creator is updating it when none was ever approved', async (who, subject) => {
    const { page, requested, sent } = await open(subject())
    await waitForTestId(page, 'avatar-preview-notice', 30_000)
    expect(await page.textContent('[data-testid="avatar-preview-notice"]')).toContain('The creator is updating this item')
    expect(await page.locator('[data-testid="avatar-preview-loading"]').count()).toBe(0)
    expect(await page.locator('[data-testid="properties-panel-category"]').textContent()).toContain('Hat')
    await capture(`message-${who.replace(/\W+/g, '-')}`)
    expect(sent.join()).not.toContain(UNSENT)
    expect(requested.filter(url => url.includes(UNSENT))).toEqual([])
  })

  it.each([
    ['owner', () => standard({}, { eth_address: TEST_ADDRESS })],
    ['collaborator', () => standard({}, { managers: [TEST_ADDRESS] })],
    ['curator who is also a collaborator', () => committee(standard({}, { managers: [TEST_ADDRESS] }))],
    ['provider manager, linked', () => linked({}, [TEST_ADDRESS])]
  ] as Array<[string, () => Subject]>)('shows the %s the unsent model', async (_who, subject) => {
    const shown = subject()
    const { page, sent, requested } = await open(shown, {
      data: { catalystEntities: [entityOf(shown.item)] },
      storage: { [UNSENT]: Buffer.from('glb') }
    })
    await expect.poll(() => requested.some(url => url.endsWith(`/storage/contents/${UNSENT}`)), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => sent.length, { timeout: 30_000 }).toBeGreaterThan(0)
    expect(sent.join()).not.toContain(APPROVED)
    expect(await page.locator('[data-testid="avatar-preview-notice"]').count()).toBe(0)
  })

  it.each(READERS)('shows %s the new model once it was sent', async (_who, subject) => {
    const shown = subject()
    delete shown.item.has_unsent_files
    const { sent } = await open(shown, {
      data: { catalystEntities: [entityOf(shown.item)] },
      storage: { [UNSENT]: Buffer.from('glb') }
    })
    await expect.poll(() => sent.some(text => text.includes(`/storage/contents/${UNSENT}`)), { timeout: 30_000 }).toBe(true)
    expect(sent.join()).not.toContain(APPROVED)
  })
})
