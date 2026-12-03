// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/community-card-browser.tsx')

type CardGeometry = {
  cover: number
  height: number
  focused: boolean
  fullLines: number
  partialLines: number
  completeText: boolean
}

function geometry(id: string) {
  return browser.evaluate<CardGeometry>(`(() => {
    const card = document.querySelector('#${id} article')
    const paragraph = [...card.querySelectorAll('p')].find((node) =>
      node.textContent.startsWith('Community description')
    )
    let fullLines = 0
    let partialLines = 0
    if (paragraph) {
      const text = document.createRange()
      text.selectNodeContents(paragraph)
      const bounds = paragraph.getBoundingClientRect()
      const parent = paragraph.parentElement.getBoundingClientRect()
      const bottom = Math.min(bounds.bottom, parent.bottom)
      const uniqueRows = new Map([...text.getClientRects()].map((line) => [line.top, line]))
      const visibleLines = [...uniqueRows.values()].filter((line) => line.top < bottom)
      fullLines = visibleLines.filter((line) => line.bottom <= bottom).length
      partialLines = visibleLines.length - fullLines
    }
    return {
      cover: Math.round(card.firstElementChild.getBoundingClientRect().height),
      height: Math.round(card.getBoundingClientRect().height),
      focused: card.querySelector('a').matches(':focus-visible'),
      fullLines,
      partialLines,
      completeText: paragraph?.textContent.endsWith('and more experiences.') ?? false
    }
  })()`)
}

async function hover(id: string) {
  const point = await browser.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('#${id} article').getBoundingClientRect()
    return { x: card.left + card.width / 2, y: card.top + card.height / 2 }
  })()`)
  await browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
}

describe('when a community card reveals a long description', () => {
  it('should show whole lines at each width and preserve its height on focus and hover', async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 1050,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    })
    await browser.session.navigate(browser.origin)
    await browser.evaluate(`(async () => {
      for (let attempt = 0; attempt < 100 && !document.querySelector('#narrow article'); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await document.fonts.ready
    })()`)

    const narrowRest = await geometry('narrow')
    const wideRest = await geometry('wide')
    expect(narrowRest).toMatchObject({
      cover: 200,
      fullLines: 0,
      partialLines: 0,
      completeText: true
    })

    await browser.session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9
    })
    await browser.session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' })
    expect(await geometry('narrow')).toMatchObject({
      cover: 155,
      height: narrowRest.height,
      focused: true,
      fullLines: 2,
      partialLines: 0,
      completeText: true
    })

    await hover('wide')
    expect(await geometry('wide')).toMatchObject({
      height: wideRest.height,
      fullLines: 3,
      partialLines: 0,
      completeText: true
    })

    await hover('empty')
    expect(await geometry('empty')).toMatchObject({ cover: 200, fullLines: 0, partialLines: 0 })
  })
})
