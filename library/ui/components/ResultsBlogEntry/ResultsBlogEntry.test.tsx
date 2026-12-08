import { fireEvent, render } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { highlightRuns } from './highlight'
import { ResultsBlogEntry } from './ResultsBlogEntry'

const title = 'Decentraland Worlds: Your Place Online'
const summary = 'Here is how Decentraland Worlds work'
const titleOf = (root: HTMLElement) => root.querySelector('.title')
const summaryOf = (root: HTMLElement) => root.querySelector('.summary')
const image = 'https://img.example/w.png'

describe('ResultsBlogEntry', () => {
  let container: HTMLElement

  describe('when the term matches words in the title and the summary', () => {
    beforeEach(() => {
      ;({ container } = render(
        <ResultsBlogEntry title={title} summary={summary} term="decen" image={image} />
      ))
    })

    it('should highlight the matched word in the title', () => {
      expect([...titleOf(container)!.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
        'Decentraland'
      ])
    })

    it('should highlight the matched word in the summary', () => {
      expect([...summaryOf(container)!.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
        'Decentraland'
      ])
    })

    it('should keep the full title and summary text', () => {
      expect(container.textContent).toBe(title + summary)
    })

    it('should not be interactive', () => {
      expect(container.querySelector('a, button, [tabindex]')).toBeNull()
    })

    it('should keep its picture out of the accessible name', () => {
      expect(container.querySelector('img')?.getAttribute('alt')).toBe('')
    })

    it('should default to the explorer product', () => {
      expect(container.firstElementChild).toHaveAttribute('data-product', 'explorer')
    })
  })

  describe('when the term contains markup', () => {
    it('should render it as text, never as HTML', () => {
      ;({ container } = render(
        <ResultsBlogEntry title="<b>bold</b> claims" term="<b>" product="web" />
      ))
      expect(container.querySelector('b')).toBeNull()
      expect(container.textContent).toBe('<b>bold</b> claims')
      expect(container.querySelector('mark')?.textContent).toBe('b')
    })
  })

  describe('when the term is empty', () => {
    it('should mark nothing', () => {
      ;({ container } = render(<ResultsBlogEntry title={title} summary={summary} term="" />))
      expect(container.querySelector('mark')).toBeNull()
    })
  })

  describe('when the term is not found', () => {
    it('should mark nothing and keep the text', () => {
      ;({ container } = render(<ResultsBlogEntry title={title} summary={summary} term="zzz" />))
      expect(container.querySelector('mark')).toBeNull()
      expect(container.textContent).toBe(title + summary)
    })
  })

  describe('when there is no picture and the summary is empty', () => {
    beforeEach(() => {
      ;({ container } = render(<ResultsBlogEntry title={title} summary="" product="web" />))
    })

    it('should paint the placeholder instead of a picture', () => {
      expect(container.querySelector('img')).toBeNull()
    })

    it('should omit the empty summary', () => {
      expect(summaryOf(container)).toBeNull()
      expect(container.textContent).toBe(title)
    })
  })

  describe('when the picture fails to load', () => {
    it('should fall back to the placeholder', () => {
      ;({ container } = render(<ResultsBlogEntry title={title} image={image} />))
      fireEvent.error(container.querySelector('img')!)
      expect(container.querySelector('img')).toBeNull()
    })
  })

  describe('when the title and summary are long', () => {
    it('should keep the whole text for the line clamp to cut, not truncate it itself', () => {
      const long = 'Decentraland '.repeat(40).trim()
      ;({ container } = render(<ResultsBlogEntry title={long} summary={long} term="dec" />))
      expect(container.textContent).toBe(long + long)
    })
  })

  describe('when a keyboard selects it', () => {
    it('should paint the hover state', () => {
      ;({ container } = render(<ResultsBlogEntry title={title} active />))
      expect(container.firstElementChild).toHaveAttribute('data-active', 'true')
    })
  })
})

describe('highlightRuns', () => {
  describe('when the query is a prefix of a word in another case', () => {
    it('should mark the whole word the prefix matches', () => {
      expect(highlightRuns('Spot Scams & Stay Safe in Decentraland', 'decen')).toEqual([
        { text: 'Spot Scams & Stay Safe in ', match: false },
        { text: 'Decentraland', match: true }
      ])
    })
  })

  describe('when the query has several words', () => {
    it('should mark every word of the query, keeping the text between them', () => {
      expect(highlightRuns('Genesis Plaza relaunched', 'plaza GEN')).toEqual([
        { text: 'Genesis', match: true },
        { text: ' ', match: false },
        { text: 'Plaza', match: true },
        { text: ' relaunched', match: false }
      ])
    })
  })

  describe('when the query only matches inside a word', () => {
    it('should not mark the match', () => {
      expect(highlightRuns('Regenesis Labs', 'genesis')).toEqual([
        { text: 'Regenesis Labs', match: false }
      ])
    })
  })

  describe('when the query has punctuation and the text has accented words', () => {
    it('should ignore the punctuation and mark the accented word', () => {
      expect(highlightRuns('Música en vivo', '"mús"!')).toEqual([
        { text: 'Música', match: true },
        { text: ' en vivo', match: false }
      ])
    })
  })

  describe('when the query is blank', () => {
    it('should leave the text unmarked', () => {
      expect(highlightRuns('Decentraland', '  ')).toEqual([
        { text: 'Decentraland', match: false }
      ])
    })
  })

  describe('when the text is empty', () => {
    it('should return no runs', () => {
      expect(highlightRuns('', 'decen')).toEqual([])
    })
  })
})
