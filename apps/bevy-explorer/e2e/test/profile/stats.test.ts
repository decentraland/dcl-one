import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { growth, median, medianInterval } from '../../profile/stats.ts'

describe('when a value is compared from visit to visit', () => {
  it('should leave the first two visits out, where the caches fill', () => {
    assert.deepEqual(growth([100, 180, 200, 210, 220, 230]), { total: 30, perVisit: 10, visits: 4 })
  })

  it('should not let one odd visit set the growth of each', () => {
    assert.equal(growth([0, 0, 200, 200, 290, 200, 200])!.perVisit, 0)
  })

  it('should say nothing with fewer than three visits left', () => {
    assert.equal(growth([1, 2, 3, 4]), undefined)
  })

  it('should say nothing when a visit was not read', () => {
    assert.equal(growth([1, 2, 3, null, 5, 6]), undefined)
  })
})

describe('when a median is taken', () => {
  it('should be the middle value, or the middle of the two', () => {
    assert.equal(median([3, 1, 2]), 2)
    assert.equal(median([4, 1, 2, 3]), 2.5)
  })
})

describe("when a median's interval is taken", () => {
  it('should reach from the least to the most of six values', () => {
    assert.deepEqual(medianInterval([3, 1, 2, 6, 5, 4]), { low: 1, high: 6, confidence: 1 - 2 / 64 })
  })

  it('should leave out the odd one at each end once there are nine', () => {
    assert.deepEqual(medianInterval([1, 2, 3, 4, 5, 6, 7, 8, 100]), { low: 2, high: 8, confidence: 1 - (2 * 10) / 512 })
  })

  it('should give none for values too few to be 95 % sure', () => {
    assert.equal(medianInterval([1, 1, 1, 1, 1]), undefined)
    assert.equal(medianInterval([]), undefined)
  })
})
