import { afterEach, describe, expect, it, vi } from 'vitest'
import { primeRemoteFlags, REMOTE_FLAG, remoteFlag } from '@dcl/one-ui/apps/shop/remote-flags'
import { primeShellFlags } from '../shell/shop/flags'

// The shell's rollout flags (MANA in the in-world Shop, Credits and MANA together, a NAME with Ethereum MANA): this
// site's reading of them, as the web Shop's, never the feature-flags service, which refuses some of /play's origins.

afterEach(() => {
  vi.unstubAllGlobals()
  primeRemoteFlags(null)
})

describe("the shell's rollout flags", () => {
  it("are this site's reading, with the variants: MANA in the in-world Shop is on where the site says so", async () => {
    const list = `0x${'a'.repeat(40)}`
    const f = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({ flags: { 'dapps-shop-mana-in-world': true, 'dapps-shop-my-store': true }, variants: { 'dapps-shop-my-store': list } })
    )
    vi.stubGlobal('fetch', f)
    await primeShellFlags()
    expect(f.mock.calls.map(([url]) => String(url))).toEqual(['/internal/feature-flags?variants=1'])
    expect(remoteFlag(REMOTE_FLAG.manaInWorld)).toBe(true)
    expect(remoteFlag(REMOTE_FLAG.creditsManaSplit)).toBe(false)
  })

  it.each([
    ['the site has no reading yet', () => Response.json({ error: 'flags unavailable' }, { status: 503 })],
    ['the answer is malformed', () => Response.json({ flags: { 'dapps-shop-mana-in-world': 'yes' } })],
    ['the request fails', () => Promise.reject(new TypeError('Failed to fetch'))]
  ])('stay off when %s', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(async () => answer()))
    await expect(primeShellFlags()).rejects.toThrow()
    expect(remoteFlag(REMOTE_FLAG.manaInWorld)).toBe(false)
  })
})
