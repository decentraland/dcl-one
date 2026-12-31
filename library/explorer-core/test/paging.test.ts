import { describe, it, expect, vi } from 'vitest'
import { readAllPages, readPages } from '../engine/paging'

// Audit backpack-emotes-11: owned emotes were one request of 200, so collectors lost the rest.
describe('readAllPages', () => {
  const items = Array.from({ length: 450 }, (_, i) => i)
  const api = vi.fn(async (pageNum: number) => ({ elements: items.slice((pageNum - 1) * 200, pageNum * 200), totalAmount: 450 }))

  it('keeps reading until totalAmount is reached', async () => {
    expect(await readAllPages(api, { pageSize: 200, maxPages: 25 })).toHaveLength(450)
    expect(api).toHaveBeenCalledTimes(3)
  })

  it('stops at maxPages', async () => {
    expect(await readAllPages(api, { pageSize: 200, maxPages: 2 })).toHaveLength(400)
  })

  it('rejects when a page fails instead of returning a short list', async () => {
    const flaky = vi.fn(async (pageNum: number) => {
      if (pageNum === 2) throw new Error('HTTP 503')
      return { elements: items.slice(0, 200), totalAmount: 450 }
    })
    await expect(readAllPages(flaky, { pageSize: 200, maxPages: 25 })).rejects.toThrow('HTTP 503')
  })
})

// What a read lacks says the player doesn't hold it only when the read is the whole listing.
describe('readPages', () => {
  const opts = { pageSize: 2, maxPages: 3 }
  const pages = (...answers: Array<{ elements?: number[]; totalAmount?: number }>) => vi.fn(async (pageNum: number) => answers[pageNum - 1] ?? {})

  it('is complete once the rows reach the total, an empty listing included', async () => {
    expect(await readPages(pages({ elements: [1, 2], totalAmount: 3 }, { elements: [3], totalAmount: 3 }), opts)).toEqual({ rows: [1, 2, 3], complete: true })
    expect(await readPages(pages({ elements: [], totalAmount: 0 }), opts)).toEqual({ rows: [], complete: true })
  })

  it('is not on a short page before the total, a page without its list or its total, or at the page cap', async () => {
    expect(await readPages(pages({ elements: [1], totalAmount: 2 }), opts)).toEqual({ rows: [1], complete: false })
    expect(await readPages(pages({}), opts)).toEqual({ rows: [], complete: false })
    expect(await readPages(pages({ elements: [1] }), opts)).toEqual({ rows: [1], complete: false })
    const full = vi.fn(async (pageNum: number) => ({ elements: [pageNum * 10, pageNum * 10 + 1], totalAmount: 99 }))
    expect(await readPages(full, opts)).toEqual({ rows: [10, 11, 20, 21, 30, 31], complete: false })
  })

  it('is not when the total changes between pages, or a row repeats where rows are keyed', async () => {
    expect(await readPages(pages({ elements: [1, 2], totalAmount: 3 }, { elements: [], totalAmount: 2 }), opts)).toEqual({ rows: [1, 2], complete: false })
    expect(await readPages(pages({ elements: [1, 2], totalAmount: 3 }, { elements: [2], totalAmount: 3 }), { ...opts, key: String })).toEqual({ rows: [1, 2, 2], complete: false })
    expect(await readPages(pages({ elements: [1, 2], totalAmount: 3 }, { elements: [3], totalAmount: 3 }), { ...opts, key: String })).toEqual({ rows: [1, 2, 3], complete: true })
  })

  it('reads the same rows as readAllPages', async () => {
    const shifting = pages({ elements: [1, 2], totalAmount: 5 }, { elements: [3, 4], totalAmount: 4 })
    expect((await readPages(shifting, opts)).rows).toEqual(await readAllPages(pages({ elements: [1, 2], totalAmount: 5 }, { elements: [3, 4], totalAmount: 4 }), opts))
  })
})
