// @vitest-environment node
import { expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/contract-link-browser.tsx')

it("should keep a contract link's mark on the line of its name's last word, at any width", async () => {
  await b.session.navigate(b.origin)
  await waitForFixture(
    'Contract link fixture',
    () =>
      b.evaluate<boolean>(
        `Boolean(document.querySelector('#line a svg') && document.fonts.status === 'loaded')`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => b.session.runtimeErrors
  )
  const { apart, lines } = await b.evaluate<{ apart: number[]; lines: number }>(`(() => {
    const line = document.querySelector('#line'), link = line.querySelector('a'), svg = link.querySelector('svg')
    const middle = (r) => (r.top + r.bottom) / 2
    const last = document.createRange(), name = link.firstChild
    last.setStart(name, name.length - 1)
    last.setEnd(name, name.length)
    const apart = [], heights = new Set()
    for (let width = 90; width <= 420; width++) {
      line.style.width = width + 'px'
      heights.add(line.offsetHeight)
      const word = last.getBoundingClientRect()
      if (Math.abs(middle(word) - middle(svg.getBoundingClientRect())) > word.height / 2) apart.push(width)
    }
    return { apart, lines: heights.size }
  })()`)
  expect(lines).toBeGreaterThan(2)
  expect(apart).toEqual([])
})
