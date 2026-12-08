import { type ElementHandle, type Page } from 'playwright-core'

export const byTestId = (id: string) => `[data-testid="${id}"]`

export async function waitForText(page: Page, text: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction((t: string) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), text, {
    timeout
  })
}

export async function waitForTestId(
  page: Page,
  id: string,
  timeout = 20_000
): Promise<ElementHandle<SVGElement | HTMLElement>> {
  const handle = await page.waitForSelector(byTestId(id), { timeout, state: 'visible' })
  if (!handle) throw new Error(`[data-testid="${id}"] never appeared`)
  return handle
}

export async function clickTestId(page: Page, id: string, timeout = 20_000): Promise<void> {
  const handle = await waitForTestId(page, id, timeout)
  // Centered first: a sticky footer at a scrolling panel's edge could take the
  // click.
  await handle.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await handle.click()
}

export async function testIdsStartingWith(page: Page, prefix: string): Promise<string[]> {
  return page.$$eval(`[data-testid^="${prefix}"]`, els => els.map(el => el.getAttribute('data-testid') ?? ''))
}

/**
 /**
  * Opens a `~/components/Select`, clicking again until its listbox shows:
  * async results can reflow a modal between locating the trigger and clicking
  * it.
  */
async function openSelect(page: Page, testId: string, timeout = 20_000): Promise<void> {
  const listbox = byTestId(`${testId}-listbox`)
  const deadline = Date.now() + timeout
  for (;;) {
    if (await page.$(listbox)) return
    await clickTestId(page, testId, Math.max(deadline - Date.now(), 1))
    try {
      await page.waitForSelector(listbox, { state: 'visible', timeout: 2_000 })
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
    }
  }
}

export async function selectOption(page: Page, testId: string, value: string): Promise<void> {
  await openSelect(page, testId)
  await clickTestId(page, `${testId}-option-${value}`)
}

export async function selectOptions(page: Page, testId: string): Promise<string[]> {
  await openSelect(page, testId)
  const values = await testIdsStartingWith(page, `${testId}-option-`)
  await page.keyboard.press('Escape')
  return values.map(id => id.slice(`${testId}-option-`.length))
}

export async function waitForEnabled(page: Page, id: string, timeout = 20_000): Promise<void> {
  await page.waitForFunction(
    (selector: string) => {
      const el = document.querySelector(selector)
      return !!el && !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true'
    },
    byTestId(id),
    { timeout }
  )
}

export async function isHidden(page: Page, id: string): Promise<boolean> {
  const handle = await page.$(byTestId(id))
  return handle ? !(await handle.isVisible()) : false
}

export async function waitForToast(page: Page, type: 'success' | 'warn' | 'error' | 'info' = 'success') {
  await page.waitForSelector(`[data-testid="toast"][data-type="${type}"]`, { timeout: 20_000, state: 'attached' })
}

export async function waitForEditor(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="item-editor-page"][data-mode="edit"]', {
    timeout: 30_000,
    state: 'attached'
  })
}

export async function isShown(page: Page, id: string): Promise<boolean> {
  const handle = await page.$(byTestId(id))
  return handle ? handle.isVisible() : false
}

export async function check(page: Page, testId: string): Promise<void> {
  await page.waitForSelector(byTestId(testId), { state: 'attached' })
  await page.$eval(byTestId(testId), el => (el as HTMLInputElement).click())
}

export async function uploadFiles(page: Page, trigger: () => Promise<void>, paths: string[]): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10_000 }), trigger()])
  await chooser.setFiles(paths)
}
