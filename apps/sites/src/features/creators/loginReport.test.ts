// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import generatedContract from '@/core/lib/telemetry/telemetry-contract.json'
import { dropTrackedUser, restoreTrackedUser } from '@/core/lib/telemetry/tracked-user'
import { validateEventAgainst, type TelemetryContract } from '@/core/lib/telemetry/validate'

import { markCreatorsSignIn, reportLogin, resetLoginReportForTests } from './loginReport'

const WALLET = `0x${'ab'.repeat(20)}`
const MIXED_CASE_WALLET = `0x${'aB'.repeat(20)}`
const OTHER_WALLET = `0x${'cd'.repeat(20)}`
const session = async () => ({ sid: 'sid-example', userId: WALLET })
const fetchMock = vi.fn((..._args: unknown[]) => Promise.resolve(new Response(null, { status: 200 })))

/** The requests that left for Segment, parsed. */
function sent(): Array<Record<string, any>> {
  return fetchMock.mock.calls.map(call => JSON.parse((call[1] as RequestInit).body as string))
}

beforeEach(() => {
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  Object.assign(window, { __DCL_PUBLIC__: { SEGMENT_WRITE_KEY: 'sites-key-example', SHOP_SEGMENT_WRITE_KEY: 'shop-key-example' } })
  sessionStorage.clear()
  localStorage.clear()
  resetLoginReportForTests()
})

afterEach(() => {
  restoreTrackedUser()
  vi.unstubAllGlobals()
})

describe('when the creators pages are signed in as an account the server session names', () => {
  it('should send Login to the Sites source as a restored session, with the wallet only as userId', async () => {
    await reportLogin({ address: MIXED_CASE_WALLET, kind: 'web3' }, session)

    const [message, ...rest] = sent()
    expect(rest).toEqual([])
    expect(message).toMatchObject({ type: 'track', event: 'Login', userId: WALLET, writeKey: 'sites-key-example' })
    expect(message.properties).toEqual({ restoreSession: true })
    expect(JSON.stringify({ properties: message.properties, context: message.context }).toLowerCase()).not.toContain(WALLET)
  })

  it('should match the event contract', async () => {
    await reportLogin({ address: WALLET, kind: 'web3' }, session)

    expect(validateEventAgainst(generatedContract as TelemetryContract, 'Login', sent()[0].properties)).toEqual([])
  })

  it('should send it once per account, however many times it is asked', async () => {
    await Promise.all([reportLogin({ address: WALLET, kind: 'web3' }, session), reportLogin({ address: WALLET, kind: 'web3' }, session)])
    await reportLogin({ address: WALLET, kind: 'web3' }, session)

    expect(sent()).toHaveLength(1)
  })
})

describe('when the visitor comes back from a sign-in started on a creators page', () => {
  beforeEach(() => {
    markCreatorsSignIn()
  })

  it('should send Login as a new session and forget the mark', async () => {
    await reportLogin({ address: WALLET, kind: 'web3' }, session)
    resetLoginReportForTests()
    await reportLogin({ address: WALLET, kind: 'web3' }, session)

    expect(sent().map(message => message.properties)).toEqual([{ restoreSession: false }, { restoreSession: true }])
  })

  it('should keep the mark while the server session does not name the account yet', async () => {
    await reportLogin({ address: WALLET, kind: 'web3' }, async () => ({ sid: 'sid-example', userId: '' }))
    await reportLogin({ address: WALLET, kind: 'web3' }, session)

    expect(sent().map(message => message.properties)).toEqual([{ restoreSession: false }])
  })
})

describe('when the account signed in through Magic', () => {
  it('should name Magic as the provider, within the event contract', async () => {
    localStorage.setItem('dcl:auth:magic-session', '1')

    await reportLogin({ address: WALLET, kind: 'managed' }, session)

    expect(sent()[0].properties).toEqual({ restoreSession: true, providerType: 'magic' })
    expect(validateEventAgainst(generatedContract as TelemetryContract, 'Login', sent()[0].properties)).toEqual([])
  })
})

describe('when the server session does not vouch for the account', () => {
  it.each([
    ['names another account', async () => ({ sid: 'sid-example', userId: OTHER_WALLET })],
    ['names no account', async () => ({ sid: 'sid-example' })],
    ['cannot be read', async () => null],
    ['fails', async () => Promise.reject(new Error('offline'))]
  ])('should send nothing when it %s', async (_case, lookup) => {
    await expect(reportLogin({ address: WALLET, kind: 'web3' }, lookup)).resolves.toBeUndefined()

    expect(sent()).toEqual([])
  })

  it('should send nothing while a sign-out is under way', async () => {
    dropTrackedUser()

    await reportLogin({ address: WALLET, kind: 'web3' }, session)

    expect(sent()).toEqual([])
  })
})
