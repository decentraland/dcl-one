// @vitest-environment jsdom
import './test/setup'
import { describe, it, expect } from 'vitest'
import { pageRangeLabel } from './pagination'

describe('pageRangeLabel', () => {
  it('spans the first page from 1 to the page size', () => {
    expect(pageRangeLabel(1, 20, 20)).toBe('1-20')
  })

  it('offsets later pages and stops at the last returned item', () => {
    expect(pageRangeLabel(3, 20, 7)).toBe('41-47')
  })

  it('collapses a single item to one index and an empty page to 0', () => {
    expect(pageRangeLabel(1, 8, 1)).toBe('1')
    expect(pageRangeLabel(1, 8, 0)).toBe('0')
  })
})
