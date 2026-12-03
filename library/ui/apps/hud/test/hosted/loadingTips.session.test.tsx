import { describe, it, expect } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { renderSession } from '../harness'

describe('loading tips from the feature flags', () => {
  it('asks the bridge scene once and keeps the tips it answers', async () => {
    const h = renderSession()
    await waitFor(() => expect(h.driver.sent.some((m) => m.kind === 'getLoadingTips')).toBe(true))
    const asks = h.driver.sent.filter((m) => m.kind === 'getLoadingTips')
    expect(asks).toHaveLength(1)
    expect(h.session().loadingTips).toBeNull()
    const requestId = (asks[0] as { requestId: number }).requestId
    const tips = { newUsers: ['say_hi'], returningUsers: ['hang_out'] }
    act(() => h.driver.emit({ kind: 'loadingTips', requestId, tips }))
    await waitFor(() => expect(h.session().loadingTips).toEqual(tips))
  })

  // The overlay's built-in tips for no list are in loadingScreen.test.tsx.
  it('takes no list as the answer: it does not ask again, and keeps no tips', async () => {
    const h = renderSession()
    await waitFor(() => expect(h.driver.sent.some((m) => m.kind === 'getLoadingTips')).toBe(true))
    const ask = h.driver.sent.find((m) => m.kind === 'getLoadingTips') as { requestId: number }
    act(() => h.driver.emit({ kind: 'loadingTips', requestId: ask.requestId, tips: null }))
    // a late answer to the same request changes nothing: the request is settled
    act(() => h.driver.emit({ kind: 'loadingTips', requestId: ask.requestId, tips: { newUsers: ['say_hi'], returningUsers: [] } }))
    expect(h.session().loadingTips).toBeNull()
    expect(h.driver.sent.filter((m) => m.kind === 'getLoadingTips')).toHaveLength(1)
  })
})
