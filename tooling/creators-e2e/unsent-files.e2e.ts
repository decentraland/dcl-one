import { mkdirSync, readFileSync } from 'node:fs'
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
import { FIXTURE } from './helpers/files'
import { TEST_ADDRESS } from './helpers/session'

let app: App | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

const CREATOR = '0x' + '44'.repeat(20)
const APPROVED = 'bafyapproved'
/** In no fake storage unless a test adds them: the node answers 404 to who can't read them. */
const UNSENT = 'bafyunsent'
const UNSENT_THUMBNAIL = 'bafyunsentthumb'
const MALE = 'urn:decentraland:off-chain:base-avatars:BaseMale'
const FEMALE = 'urn:decentraland:off-chain:base-avatars:BaseFemale'
const NEVER_TOLD = ['Corsair Hat', 'Secret words', UNSENT]

/** The three bodies the node answers for one item, by who reads it. */
const changes: Partial<RemoteItemRow> = {
  name: 'Corsair Hat',
  description: 'Secret words',
  eth_address: CREATOR,
  contents: { 'male/hat.glb': UNSENT, 'female/hat.glb': UNSENT, 'thumbnail.png': UNSENT_THUMBNAIL },
  unsent_changes: 'visible',
  approved_thumbnail: HASH.thumbnail
}
const approved: Partial<RemoteItemRow> = {
  name: 'Pirate Hat',
  description: 'As approved',
  eth_address: CREATOR,
  contents: { 'approved.glb': APPROVED, 'thumbnail.png': HASH.thumbnail },
  data: {
    category: 'hat',
    tags: [],
    hides: [],
    replaces: [],
    representations: [
      {
        bodyShapes: [MALE, FEMALE],
        mainFile: 'approved.glb',
        contents: ['approved.glb'],
        overrideHides: [],
        overrideReplaces: []
      }
    ]
  },
  unsent_changes: 'approved'
}
const withheld: Partial<RemoteItemRow> = {
  name: 'Corsair Hat',
  description: null,
  thumbnail: null,
  eth_address: CREATOR,
  contents: {},
  data: { tags: [], representations: [] },
  metrics: null,
  is_approved: false,
  in_catalyst: false,
  unsent_changes: 'withheld'
}

const entityOf = (item: RemoteItemRow) => ({
  version: 'v3',
  id: 'bafyentity',
  type: 'wearable',
  pointers: [item.urn!.toLowerCase()],
  timestamp: 1,
  content: Object.entries(approved.contents!).map(([file, hash]) => ({ file, hash })),
  metadata: { id: item.urn, name: approved.name, description: approved.description, data: approved.data }
})

type Body = Partial<RemoteItemRow>
type Subject = { collection: RemoteCollectionRow; item: RemoteItemRow; builder: LaunchOptions['builder'] }

function standard(body: Body, roles: Partial<RemoteCollectionRow> = {}): Subject {
  const collection = publishedCollection({ eth_address: CREATOR, ...roles })
  const item = publishedItem(collection, 0, body)
  return { collection, item, builder: { collections: [collection], items: [item] } }
}

function linked(body: Body, managers = [CREATOR]): Subject {
  const collection = linkedCollection({ name: 'Brand X Hats' })
  const item = linkedItem(collection, 0, { is_published: true, is_approved: true, ...body })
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
  const reviews = !!subject.builder?.committee
  app = await launchApp({
    path: `/collections/editor?collection=${subject.collection.id}&item=${subject.item.id}${reviews ? '&reviewing=true' : ''}`,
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
  await waitForText(page, subject.item.name, 45_000)
  return { page, requested, sent }
}

async function capture(name: string) {
  const dir = process.env.E2E_CAPTURES
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await app!.page.screenshot({ path: join(dir, `${name}.png`) })
}

const READERS: Array<[string, (body: Body) => Subject]> = [
  ['a curator', body => committee(standard(body))],
  ['a minter', body => standard(body, { minters: [TEST_ADDRESS] })],
  ['someone with no role', body => standard(body)],
  ['a curator, linked', body => committee(linked(body))],
  ['someone with no role, linked', body => linked(body)]
]

describe('an item with changes its creator has not sent to review', () => {
  it.each(READERS)('shows %s the approved version whole, from where anyone reads it', async (who, subject) => {
    const shown = subject(approved)
    const { page, requested, sent } = await open(shown, {
      data: { catalystEntities: [entityOf(shown.item)] },
      storage: { [APPROVED]: Buffer.from('glb') }
    })
    await expect.poll(() => sent.some(text => text.includes(`/storage/contents/${APPROVED}`)), { timeout: 30_000 }).toBe(true)
    const thumbnail = page.locator('[data-testid="properties-panel"] img').first()
    expect(await thumbnail.getAttribute('src')).toContain(`/storage/contents/${HASH.thumbnail}`)
    await capture(`approved-version-${who.replace(/\W+/g, '-')}`)
    const launch = page.locator('[data-testid="editor-preview"]')
    expect(await launch.count()).toBe(who.startsWith('a curator') ? 1 : 0)
    if (await launch.count()) expect(await launch.isEnabled()).toBe(true)
    const text = await page.textContent('body')
    for (const secret of NEVER_TOLD) expect(text + sent.join() + requested.join()).not.toContain(secret)
  })

  it.each(READERS)('tells %s the creator is updating it when none was ever approved', async (who, subject) => {
    const { page, requested } = await open(subject(withheld))
    await waitForTestId(page, 'avatar-preview-notice', 30_000)
    expect(await page.textContent('[data-testid="avatar-preview-notice"]')).toContain('The creator is updating this item')
    expect(await page.locator('[data-testid="avatar-preview-loading"]').count()).toBe(0)
    expect(await page.locator('[data-testid="properties-panel-category"]').count()).toBe(0)
    expect(await page.locator('[data-testid="editor-preview"]').count()).toBe(0)
    expect(await page.locator('[data-testid="properties-panel-category"]').count()).toBe(0)
    await capture(`message-${who.replace(/\W+/g, '-')}`)
    expect(requested.filter(url => /\/storage\/contents\/(undefined|null)?$/.test(url))).toEqual([])
  })

  it.each([
    ['owner', () => standard(changes, { eth_address: TEST_ADDRESS })],
    ['collaborator', () => standard(changes, { managers: [TEST_ADDRESS] })],
    ['curator who is also a collaborator', () => committee(standard(changes, { managers: [TEST_ADDRESS] }))],
    ['provider manager, linked', () => linked(changes, [TEST_ADDRESS])]
  ] as Array<[string, () => Subject]>)('shows the %s the changes, read by its session', async (who, subject) => {
    const shown = subject()
    const { page, sent, requested } = await open(shown, {
      data: { catalystEntities: [entityOf(shown.item)] },
      storage: { [UNSENT]: Buffer.from('glb'), [UNSENT_THUMBNAIL]: readFileSync(FIXTURE.thumbnail) }
    })
    await expect.poll(() => requested.some(url => url.endsWith(`/storage/contents/${UNSENT}`)), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => sent.length, { timeout: 30_000 }).toBeGreaterThan(0)
    const thumbnail = page.locator('[data-testid="properties-panel"] img').first()
    expect(await thumbnail.getAttribute('src')).toMatch(/^blob:/)
    await capture(`changes-${who.replace(/\W+/g, '-')}`)
    expect(sent.join()).not.toContain(APPROVED)
    expect(await page.locator('[data-testid="avatar-preview-notice"]').count()).toBe(0)
  })

  it.each(READERS)('shows %s the new version once it was sent', async (_who, subject) => {
    const shown = subject({ ...changes, unsent_changes: undefined, approved_thumbnail: undefined })
    const { sent } = await open(shown, {
      data: { catalystEntities: [entityOf(shown.item)] },
      storage: { [UNSENT]: Buffer.from('glb') }
    })
    await expect.poll(() => sent.some(text => text.includes(`/storage/contents/${UNSENT}`)), { timeout: 30_000 }).toBe(true)
    expect(sent.join()).not.toContain(APPROVED)
  })
})
