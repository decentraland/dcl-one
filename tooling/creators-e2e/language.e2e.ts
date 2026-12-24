import { afterEach, describe, expect, it } from 'vitest'
import { collection, wearable } from './fixtures'
import { launchApp, type App } from './helpers/app'
import { BASE } from './helpers/env'
import { waitForTestId, waitForText } from './helpers/dom'

let app: App | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

const draft = collection({ name: 'Summer Drafts' })
const builder = { collections: [draft], items: [wearable({ collection_id: draft.id })] }

describe('the language of the site', () => {
  it('changes the page in place from the footer and stays after a reload', async () => {
    app = await launchApp({ path: '/collections', builder })
    const { page } = app
    await waitForTestId(page, 'collections-grid')
    await waitForText(page, 'My collections')

    await page.getByRole('combobox', { name: 'Change language' }).click()
    await page.getByText('Español', { exact: true }).last().click()
    await waitForText(page, 'Mis colecciones')
    await page.getByRole('link', { name: 'Colecciones' }).first().waitFor()
    expect(await page.getAttribute('html', 'lang')).toBe('es')
    expect(await page.title()).toContain('Colecciones')

    await page.reload()
    await waitForText(page, 'Mis colecciones')
  })

  it('is used by the full-screen item editor', async () => {
    app = await launchApp({ path: '/collections', builder })
    const { page } = app
    await page.context().addCookies([{ name: 'lang', value: 'ko', url: BASE }])
    await page.goto(`${BASE}/create/collections/editor?collection=${draft.id}`)
    await waitForText(page, '웨어러블')
    expect(await page.getAttribute('html', 'lang')).toBe('ko')
  })
})
