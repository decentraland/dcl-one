import type { ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findBrowser, openSession } from '../figma/review/scripts/capture-browser.mjs'
import { serveConsumerPage } from './consumer-page.helpers'

let server: ViteDevServer
let browser: Awaited<ReturnType<typeof openSession>>

beforeAll(async () => {
  ;({ server } = await serveConsumerPage(
    'test/consumer/community-card-browser.tsx',
    '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:20px}</style>'
  ))
  browser = await openSession(
    await findBrowser([
      process.env.BROWSER_PATH,
      process.env.CHROME_PATH,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    ])
  )
}, 30_000)

afterAll(async () => {
  try {
    await browser?.close()
  } finally {
    await server?.close()
  }
})

async function evaluate<T>(expression: string): Promise<T> {
  const result = (await browser.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })) as { result: { value: T }; exceptionDetails?: { text: string } }
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
  return result.result.value
}

const dimensions = () =>
  evaluate<{ height: number; cover: number; description: number }>(`(() => {
    const card = document.querySelector('article')
    return {
      height: card.getBoundingClientRect().height,
      cover: card.firstElementChild.getBoundingClientRect().height,
      description: card.querySelector('p[class*="descriptionText"]').parentElement.getBoundingClientRect().height
    }
  })()`)

async function loadCard(query = '') {
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1000,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false
  })
  await browser.navigate(new URL(query || '/', server.resolvedUrls!.local[0]).href)
  await evaluate(`(async () => {
    for (let i = 0; i < 100 && !document.querySelector('article'); i++)
      await new Promise(resolve => setTimeout(resolve, 50))
    await document.fonts.ready
  })()`)
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
}

describe('when a 280px community card opens its description', () => {
  it.each([
    ['', 155],
    ['?private', 123],
    ['?private&sent', 155]
  ])(
    'should preserve its height in state %s while the cover changes to %i px',
    async (query, expected) => {
      await loadCard(query)
      const rest = await dimensions()
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 60, y: 60 })
      await evaluate('new Promise(resolve => setTimeout(resolve, 300))')
      const hover = await dimensions()
      expect(rest.cover).toBe(200)
      expect(hover.cover).toBe(expected)
      expect(hover.description).toBe(200 - expected)
      expect(hover.height).toBe(rest.height)
    }
  )

  it('should route a cover click to Open and an action click only to Join', async () => {
    await loadCard()
    const actionOwnsPoint = await evaluate<boolean>(`(() => {
      const action = Array.from(document.querySelectorAll('button')).find(node => node.textContent.trim() === 'Join')
      const box = action.getBoundingClientRect()
      const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      target.click()
      return target.closest('button') === action && document.querySelector('output').value === 'Acted'
    })()`)
    expect(actionOwnsPoint).toBe(true)
    const coverOpens = await evaluate<boolean>(`(() => {
      document.elementFromPoint(60, 60).click()
      return document.querySelector('output').value === 'Opened'
    })()`)
    expect(coverOpens).toBe(true)
  })
})
