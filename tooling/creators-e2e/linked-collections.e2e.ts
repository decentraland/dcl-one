import { afterEach, describe, expect, it } from 'vitest'
import { LINKED_CONTRACT, THIRD_PARTY_ID, collection, linkedCollection, linkedItem, thirdParty } from './fixtures'
import { launchApp, type App } from './helpers/app'
import { byTestId, check, clickTestId, waitForEnabled, waitForTestId } from './helpers/dom'
import { TEST_ADDRESS } from './helpers/session'

let app: App | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('linked collections', () => {
  it('shows a published linked collection to a manager of its third party', async () => {
    const published = linkedCollection()
    const item = linkedItem(published, 0, { is_published: true, catalyst_content_hash: 'bafylinked0' })
    app = await launchApp({
      path: `/collections/${published.id}`,
      builder: { collections: [published], items: [item], thirdParties: [thirdParty()] }
    })
    const { page } = app
    await waitForTestId(page, 'linked-item-row')
    expect(await page.$eval(byTestId('collection-status'), el => el.getAttribute('data-status'))).toBe('linked')
    expect(await page.$eval(byTestId('linked-contract-address'), el => el.textContent?.toLowerCase())).toContain(
      LINKED_CONTRACT.slice(0, 6)
    )
    await app.waitForEvent('bd_linked_collection_viewed', {
      collection_id: published.id,
      item_count: 1,
      network: 'amoy'
    })
  })

  it('submits mapped items for review with a signed slots cheque', async () => {
    const draft = linkedCollection({ is_published: false })
    const items = [linkedItem(draft, 0), linkedItem(draft, 1)]
    app = await launchApp({
      path: `/collections/${draft.id}`,
      builder: { collections: [draft], items, thirdParties: [thirdParty()], slots: { [THIRD_PARTY_ID]: 10 } }
    })
    const { page } = app
    await waitForTestId(page, 'linked-item-row')

    // Near the edge of its target: the invisible input must cover all of it.
    const target = await page.locator(byTestId('linked-select-all')).locator('..').boundingBox()
    await page.mouse.click(target!.x + target!.width - 6, target!.y + target!.height / 2)
    await waitForEnabled(page, 'publish-linked-items')
    await clickTestId(page, 'publish-linked-items')
    await waitForTestId(page, 'publish-linked-modal')

    await waitForTestId(page, 'publish-name-step')
    await page.waitForSelector(byTestId('publish-name-loading'), { state: 'hidden' })
    await page.type(byTestId('publish-email-input'), 'jane.doe@example.com')
    await check(page, 'publish-name-accept')
    await clickTestId(page, 'publish-name-confirm')

    await waitForTestId(page, 'publish-linked-items-step')
    await check(page, 'publish-linked-items-accept')
    await clickTestId(page, 'publish-linked-items-confirm')

    // Enough slots are left, so the payment step only asks to accept the terms.
    await waitForTestId(page, 'publish-linked-payment-step', 30_000)
    await check(page, 'publish-linked-terms-accept')
    await waitForEnabled(page, 'publish-linked-submit', 30_000)
    await clickTestId(page, 'publish-linked-submit')

    await waitForTestId(page, 'publish-success-modal', 60_000)
    expect(app.transactions).toHaveLength(0)
    expect(items.map(item => app!.builder.itemCurations.get(item.id)?.status)).toEqual(['pending', 'pending'])
    expect(app.builder.slots[THIRD_PARTY_ID]).toBe(8)
    expect(app.writes).toContain(`POST /builder-api/v1/collections/${draft.id}/tos`)
    await app.waitForEvent('bd_linked_items_published', { collection_id: draft.id, items: 2 })
  })

  it('says linked collections are unavailable only under the Linked filter', async () => {
    app = await launchApp({
      path: '/collections',
      builder: { collections: [collection({ name: 'Summer Drop' }), linkedCollection()], isRegistryDown: true }
    })
    const { page } = app
    const chips = () => page.$$eval(`${byTestId('status-filters')} button`, els => els.map(el => el.textContent?.trim()))
    await waitForTestId(page, 'collections-grid')
    expect(await chips()).toEqual(['All', 'Draft (1)', 'Published (0)', 'Linked'])
    expect(await page.$(byTestId('linked-collections-unavailable'))).toBeNull()

    await clickTestId(page, 'status-filter-linked')
    await waitForTestId(page, 'linked-collections-unavailable')
    expect(await page.$(byTestId('linked-collections-empty'))).toBeNull()
    expect(await chips()).toEqual(['All', 'Draft (1)', 'Published (0)', 'Linked'])
  })

  it('never tells a creator whose only collections are linked that there are none', async () => {
    app = await launchApp({
      path: '/collections',
      builder: { collections: [linkedCollection({ managers: [TEST_ADDRESS] })], isRegistryDown: true }
    })
    const { page } = app
    await waitForTestId(page, 'linked-collections-unavailable')
    expect(await page.$(byTestId('collections-empty'))).toBeNull()
  })

  it('never answers a search with no results while it leaves linked collections out', async () => {
    app = await launchApp({
      path: '/collections?q=Robots',
      builder: {
        collections: [collection({ name: 'Summer Drop' }), linkedCollection({ managers: [TEST_ADDRESS] })],
        isRegistryDown: true
      }
    })
    const { page } = app
    await waitForTestId(page, 'linked-collections-unavailable')
    expect(await page.$(byTestId('collections-no-results'))).toBeNull()
  })

  it('lists linked collections as soon as the registry is back, whatever the counts still say', async () => {
    const builder = { collections: [linkedCollection({ managers: [TEST_ADDRESS] })], isRegistryDown: true }
    app = await launchApp({ path: '/collections?status=linked', builder })
    const { page } = app
    await waitForTestId(page, 'linked-collections-unavailable')

    builder.isRegistryDown = false
    await clickTestId(page, 'status-filter-all')
    await waitForTestId(page, 'collections-grid')
    expect(await page.$(byTestId('collections-empty'))).toBeNull()
  })
})
