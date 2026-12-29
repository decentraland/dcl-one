import { expectConsoleOutput } from '@explorer-core/test/console'
import { act, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LaunchHostOptions } from '@explorer-core/engine/engineRpc'
import { PLATFORM_BANNED_REFUSAL } from '@explorer-core/engine/protocol'
import { FakeDriver, renderSession, type Harness } from '../harness'
import { pending, sessionId } from '@explorer-core/lib/analytics'
import { PRESETS } from '../../features/startup/presets'

// The web engine: launched by the page, which reads the terms state before it does.
class LaunchRecordingDriver extends FakeDriver {
  hosts: Array<LaunchHostOptions | undefined> = []
  positions: Array<string | undefined> = []
  constructor(private readonly terms: boolean | null) {
    super()
    this.welcome = null
  }
  launch(_realm?: string, position?: string, host?: LaunchHostOptions): void {
    this.hosts.push(host)
    this.positions.push(position)
  }
  termsAccepted(): boolean | null {
    return this.terms
  }
}

// A driver whose getWelcome the test answers itself.
function manual(): FakeDriver {
  const driver = new FakeDriver()
  driver.welcome = null
  return driver
}

async function signIn(h: Harness): Promise<void> {
  await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
  act(() => h.session().login.exploreAsGuest())
  await waitFor(() => expect(h.session().login.busy).toBe(false))
  await waitFor(() => expect(h.driver.sentOf('getWelcome')).toHaveLength(1))
}

async function withUrl(search: string, run: () => Promise<void>): Promise<void> {
  const url = new URL(location.href)
  history.replaceState(null, '', search)
  try {
    await run()
  } finally {
    history.replaceState(null, '', url.pathname + url.search)
  }
}

describe('welcome page', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  it('shows for a new account after sign-in, then goes straight in (no lobby) once accepted', async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    // the lobby waits for the answer, behind the bare stage
    expect(h.session().phase).toBe('welcome')
    expect(h.session().welcome.pending).toBe(true)

    h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
    await waitFor(() => expect(h.session().phase).toBe('welcome'))
    // the page shows the name the new profile offers
    expect(h.driver.sentOf('getProfile')).toHaveLength(1)
    const offered = { address: '0xguest', name: 'MicaGreywood', hasClaimedName: false, isGuest: true }
    h.driver.emit({ kind: 'profile', profile: offered })
    act(() => h.session().welcome.openLegal('terms'))
    expect(h.driver.last('openLegal')).toEqual({ kind: 'openLegal', doc: 'terms' })

    act(() => h.session().welcome.accept('NewName'))
    expect(h.driver.last('acceptWelcome')).toEqual({ kind: 'acceptWelcome', name: 'NewName' })
    expect(h.session().welcome.saving).toBe(true)

    const from = pending().length
    h.driver.emit({ kind: 'welcomeAccepted', ok: true })
    // the old sign-in site's event, with the deployed name; the engine adds the wallet
    expect(pending().slice(from).filter((e) => e.event === 'Terms of service success').map((e) => e.properties)).toEqual([
      { is_guest: true, name: 'NewName', session_id: sessionId() }
    ])
    // a new account made here skips the lobby: it travels to its home (Genesis Plaza) at once
    await waitFor(() => expect(h.session().phase).toBe('entering'))
    expect(h.driver.last('teleport')).toMatchObject({ x: 0, y: 0 })
    // the page's read held the offered name: the chosen one is read again, and the Me panel shows it
    expect(h.session().profile.data?.name).toBe('MicaGreywood')
    expect(h.driver.sentOf('getProfile')).toHaveLength(2)
    h.driver.emit({ kind: 'profile', profile: { ...offered, name: 'NewName' } })
    await waitFor(() => expect(h.session().profile.data?.name).toBe('NewName'))
  })

  it('runs a PLAY AS GUEST clicked before the engine was ready once it is', async () => {
    class BootingDriver extends FakeDriver {
      ready = false
      engineReady(): boolean {
        return this.ready
      }
      launch(): void {
        this.calls.push('launch')
      }
    }
    const driver = new BootingDriver()
    driver.welcome = null
    const h = renderSession({ userId: null }, driver)
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    expect(h.session().login.engineReady).toBe(false)
    act(() => h.session().login.exploreAsGuest())
    expect(h.session().login.acceptQueued).toBe(true)
    expect(driver.calls.filter((c) => /login|launch/i.test(c) && c !== 'getPreviousLogin')).toEqual([])
    driver.ready = true
    await waitFor(() => expect(h.session().login.acceptQueued).toBe(false))
    await waitFor(() => expect(driver.calls).toContain('loginGuest'))
    expect(driver.calls).toContain('launch')
  })

  // A failed guest sign-in leaves nothing for the account signed in next on the page: it gets its own page.
  it('shows the page to an account signed in after a failed guest sign-in', async () => {
    expectConsoleOutput('error', [['[login] post-launch login failed:', new Error('guest wallet unavailable')]])
    class FailingGuestNative extends FakeDriver {
      async loginGuest(): Promise<void> {
        throw new Error('guest wallet unavailable')
      }
      async loginNew(): Promise<void> {
        this.calls.push('loginNew')
      }
    }
    const driver = new FailingGuestNative()
    driver.welcome = null
    const h = renderSession({ userId: null }, driver)
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().login.error).toBe('guest wallet unavailable'))
    expect(h.session().login.authenticated).toBe(false)

    act(() => h.session().login.startWithAccount())
    await waitFor(() => expect(h.driver.sentOf('getWelcome')).toHaveLength(1))
    expect(h.session().login.authenticated).toBe(true)
    h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
    await waitFor(() => expect(h.session().welcome.pending).toBe(false))
    expect(h.driver.sentOf('acceptWelcome')).toEqual([])
  })

  it('stays on the page with the error when the save fails', async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
    await waitFor(() => expect(h.session().phase).toBe('welcome'))

    act(() => h.session().welcome.accept('NewName'))
    const from = pending().length
    const successes = () => pending().slice(from).filter((e) => e.event === 'Terms of service success')
    h.driver.emit({ kind: 'welcomeAccepted', ok: false, error: 'failed to deploy to server.' })
    await waitFor(() => expect(h.session().welcome.error).toBe('failed to deploy to server.'))
    expect(h.session().welcome.saving).toBe(false)
    expect(h.session().phase).toBe('welcome')
    // nothing was saved: no terms event; the retry that saves sends one
    expect(successes()).toEqual([])
    act(() => h.session().welcome.accept('OtherName'))
    h.driver.emit({ kind: 'welcomeAccepted', ok: true })
    await waitFor(() => expect(successes()).toHaveLength(1))
    expect(successes()[0].properties).toEqual({ is_guest: true, name: 'OtherName', session_id: sessionId() })
  })

  it("reports the new account's profile submit and its avatar, with the look it picked", async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
    await waitFor(() => expect(h.session().phase).toBe('welcome'))
    const from = pending().length
    const named = (name: string) => pending().slice(from).filter((e) => e.event === name).map((e) => e.properties)
    // the look screen's seventh look: body type B's third
    act(() => h.session().welcome.showLook(7, PRESETS.b[2].look))
    act(() => h.session().welcome.accept('NewName'))
    // beside the Explorer's own LETS_GO click, the old site's, with its action
    expect(named('Click Button').filter((p) => p.action != null)).toEqual([{ action: 'Submit profile', session_id: sessionId() }])
    h.driver.emit({ kind: 'welcomeAccepted', ok: false, error: 'failed to deploy to server.' })
    await waitFor(() => expect(h.session().welcome.error).toBe('failed to deploy to server.'))
    // nothing saved, no avatar yet
    expect(named('Avatar Edit Success')).toEqual([])
    act(() => h.session().welcome.accept('NewName'))
    h.driver.emit({ kind: 'welcomeAccepted', ok: true })
    await waitFor(() => expect(h.session().phase).toBe('entering'))
    expect(named('Avatar Edit Success')).toEqual([
      { is_guest: true, profile: 'NewName', body_type: 'female', preset_slot: 2, skipped: false, session_id: sessionId() }
    ])
  })

  it('a new account on a device whose terms are saved still reports its setup', async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    h.driver.emit({ kind: 'welcome', terms: false, newProfile: true })
    await waitFor(() => expect(h.session().phase).toBe('welcome'))
    act(() => h.session().welcome.accept('NewName'))
    const from = pending().length
    h.driver.emit({ kind: 'welcomeAccepted', ok: true })
    await waitFor(() => expect(h.session().phase).toBe('entering'))
    expect(pending().slice(from).filter((e) => e.event === 'Terms of service success').map((e) => e.properties.name)).toEqual(['NewName'])
  })

  it('shows the lobby once there is nothing to accept', async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    expect(h.session().phase).toBe('welcome')
    h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
  })

  it.each([
    { terms: true, newProfile: false },
    { terms: true, newProfile: true },
    { terms: false, newProfile: false }
  ])('keeps a held desktop link when the player is ready before welcome (terms $terms, new profile $newProfile)', async ({ terms, newProfile }) => {
    const query = '/?realm=club.dcl.eth&position=4,-2' + (terms ? '' : '&realmHeld=1')
    await withUrl(query, async () => {
      const driver = Object.assign(manual(), { loginNew: async () => {} })
      const h = renderSession({ userId: null }, driver)
      await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
      await act(async () => h.session().login.startWithAccount())
      // The native player can spawn before the deferred destination pick reads the link.
      driver.emit({ kind: 'event', name: 'playerReady' })
      await waitFor(() => expect(h.session().login.busy).toBe(false))
      driver.emit({ kind: 'welcome', terms, newProfile })
      if (newProfile) act(() => h.session().welcome.accept('NovaRiver'))
      if (terms) driver.emit({ kind: 'welcomeAccepted', ok: true })
      expect(driver.sentOf('teleport')).toHaveLength(1)
      expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 4, y: -2 })
      expect(driver.sentOf('getWelcome')).toHaveLength(1)
      expect(h.session().phase).toBe('entering')
    })
  })

  it('travels to a realm link held for the terms once they are accepted', async () => {
    await withUrl('/?realm=foo.dcl.eth&position=3,4', async () => {
      const h = renderSession({ userId: null }, manual())
      await signIn(h)
      h.driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      // an existing account has no terms step: they are accepted for it, with no page
      await waitFor(() => expect(h.driver.last('acceptWelcome')).toEqual({ kind: 'acceptWelcome', name: undefined }))
      expect(h.session().welcome.newProfile).toBe(false)
      expect(h.driver.sentOf('getProfile')).toHaveLength(0)
      const from = pending().length
      h.driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.session().phase).toBe('entering'))
      expect(h.driver.last('teleport')).toMatchObject({ realm: 'foo.dcl.eth', x: 3, y: 4 })
      // no setup screen showed: no terms event
      expect(pending().slice(from).filter((e) => e.event === 'Terms of service success')).toEqual([])
    })
  })

  // Desktop: the engine holds the world on its home realm rather than enter a launch realm its rule
  // does not trust, and says so with realmHeld (lib/trustedRealm.ts). The launch gate let the realm
  // through before the session existed, so the session travels there, as for a link held for the terms.
  it('travels to a realm the engine held the world over, with nothing to accept', async () => {
    await withUrl('/?realm=https%3A%2F%2Frealm.example&realmHeld=1', async () => {
      const h = renderSession({ userId: null }, manual())
      await signIn(h)
      expect(h.driver.sentOf('changeRealm')).toHaveLength(0)
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(h.driver.last('changeRealm')).toMatchObject({ realm: 'https://realm.example' }))
    })
  })

  it('travels to a realm the engine held the world over once the terms are accepted', async () => {
    await withUrl('/?realm=https%3A%2F%2Frealm.example&position=3,4&realmHeld=1', async () => {
      const h = renderSession({ userId: null }, manual())
      await signIn(h)
      h.driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      await waitFor(() => expect(h.driver.last('acceptWelcome')).toEqual({ kind: 'acceptWelcome', name: undefined }))
      expect(h.driver.sentOf('teleport')).toHaveLength(0)
      h.driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.driver.last('teleport')).toMatchObject({ realm: 'https://realm.example', x: 3, y: 4 }))
    })
  })

  it('keeps the realm the engine booted into: without the mark there is nowhere to travel', async () => {
    await withUrl('/?realm=https%3A%2F%2Frealm.example', async () => {
      const h = renderSession({ userId: null }, manual())
      await signIn(h)
      // the answer releases a held realm as it is handled (the two tests above): none is held here
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      expect(h.driver.sentOf('changeRealm')).toHaveLength(0)
      expect(h.driver.sentOf('teleport')).toHaveLength(0)
    })
  })

  it('travels to a held realm itself when no welcome page will', async () => {
    await withUrl('/?hud=0&guest=1&realm=https%3A%2F%2Frealm.example&realmHeld=1', async () => {
      const driver = manual()
      let finish!: () => void
      driver.loginGuest = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
      const h = renderSession({ userId: null }, driver)
      await waitFor(() => expect(driver.loginGuest).toHaveBeenCalledOnce())
      expect(driver.sentOf('changeRealm')).toHaveLength(0)
      finish()
      await waitFor(() => expect(h.driver.last('changeRealm')).toMatchObject({ realm: 'https://realm.example' }))
      expect(driver.sentOf('changeRealm')).toHaveLength(1)
      expect(h.driver.sentOf('getWelcome')).toHaveLength(0)
    })
  })

  // a link (or, on desktop, the realm the engine puts in the address) still shows Verifying, and a
  // new account its look and name, before the world: never the loading screen first
  it('a sign-in with a link shows Verifying, then a new account its page, then goes to the link', async () => {
    await withUrl('/?position=10,20', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(h.session().phase).toBe('welcome')
      expect(h.session().welcome.pending).toBe(true)
      h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
      await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
      expect(h.session().phase).toBe('welcome')
      expect(h.driver.sentOf('teleport')).toHaveLength(0)
      act(() => h.session().welcome.accept('NovaRiver'))
      h.driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.session().phase).toBe('entering'))
      // A repeated welcome reply must never release a second trip home.
      await waitFor(() => expect(h.session().login.busy).toBe(false))
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      expect(h.driver.sentOf('teleport')).toHaveLength(1)
      expect(h.driver.last('teleport')).toMatchObject({ x: 10, y: 20 })
    })
  })

  it('holds a web link for terms not yet accepted, and goes there once they are', async () => {
    await withUrl('/?position=10,20', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(driver.hosts).toEqual([{ holdWorld: true }])
      h.driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      await waitFor(() => expect(h.driver.sentOf('acceptWelcome')).toHaveLength(1))
      h.driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.session().phase).toBe('entering'))
      expect(h.driver.last('teleport')).toMatchObject({ x: 10, y: 20 })
    })
  })

  it('leaves a new account on the place its web link names, not at its home', async () => {
    await withUrl('/?position=10,20', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: true, newProfile: true })
      act(() => h.session().welcome.accept('Newcomer'))
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.driver.last('teleport')).toMatchObject({ x: 10, y: 20 }))
      // a launch for its home would be asked a moment later
      await act(() => new Promise((resolve) => setTimeout(resolve, 150)))
      expect(driver.positions).toEqual(['10,20'])
      expect(h.driver.sentOf('teleport')).toHaveLength(1)
    })
  })

  it('releases a held web link straight away when there is nothing to show', async () => {
    await withUrl('/?position=10,20', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(h.driver.last('teleport')).toMatchObject({ x: 10, y: 20 }))
    })
  })

  it("doesn't hold a web link once the terms are accepted", async () => {
    await withUrl('/?position=10,20', async () => {
      const driver = new LaunchRecordingDriver(true)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(driver.hosts).toEqual([undefined])
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(h.session().welcome.terms).toBe(false))
      expect(h.driver.sentOf('teleport')).toHaveLength(0)
    })
  })

  it('keeps an already launched World when a new profile needs a name but no terms', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=3,4&editor-features=experimental', async () => {
      const driver = new LaunchRecordingDriver(true)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(driver.hosts).toEqual([undefined])
      driver.emit({ kind: 'welcome', terms: false, newProfile: true })
      act(() => h.session().welcome.accept('NovaRiver'))
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(h.session().login.busy).toBe(false))
      expect(h.session().create.open).toBe(false)
      expect(driver.positions).toEqual(['3,4'])
      expect(driver.sentOf('changeRealm')).toHaveLength(0)
      expect(driver.sentOf('teleport')).toHaveLength(0)
    })
  })

  it('keeps the terms and naming step for a new player when a hosted World disables preview', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=3,4&preview', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(driver.hosts).toEqual([{ holdWorld: true }])
      driver.emit({ kind: 'welcome', terms: true, newProfile: true })
      await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
      expect(h.session().welcome.terms).toBe(true)
      expect(driver.sentOf('acceptWelcome')).toHaveLength(0)
      expect(driver.sentOf('teleport')).toHaveLength(0)
      act(() => h.session().welcome.accept('NovaRiver'))
      expect(driver.last('acceptWelcome')).toMatchObject({ name: 'NovaRiver' })
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 3, y: 4 }))
      expect(driver.sentOf('teleport')).toHaveLength(1)
    })
  })

  it("doesn't travel a second time when the engine runs a real preview", async () => {
    await withUrl('/?position=10,20&preview', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      expect(driver.hosts).toEqual([{ holdWorld: true }])
      // A real preview ignores the requested hold and asks for no terms.
      h.driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(h.session().phase).toBe('entering'))
      expect(h.driver.sentOf('changeRealm')).toHaveLength(0)
      expect(h.driver.sentOf('teleport')).toHaveLength(0)
    })
  })

  it('neither holds nor asks for the sites embed', async () => {
    await withUrl('/?hud=0&guest=1', async () => {
      const driver = new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await waitFor(() => expect(driver.hosts).toHaveLength(1))
      await waitFor(() => expect(h.session().login.busy).toBe(false))
      expect(driver.hosts).toEqual([undefined])
      expect(h.driver.sentOf('getWelcome')).toHaveLength(0)
    })
  })

  it.each([
    { native: false, accepted: true, banned: false },
    { native: false, accepted: false, banned: false },
    { native: true, accepted: true, banned: false },
    { native: true, accepted: false, banned: false },
    { native: true, accepted: true, banned: true },
    { native: false, accepted: true, banned: true }
  ])('keeps an unentered World link through sign-out (native $native, terms accepted $accepted, banned $banned)', async ({ native, accepted, banned }) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=4,-2', async () => {
      const driver = native ? manual() : new LaunchRecordingDriver(accepted)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: !accepted, newProfile: !accepted })
      await waitFor(() => expect(h.session().phase).toBe(accepted ? 'entering' : 'welcome'))
      if (banned) {
        driver.emit({ kind: 'platformBan', ban: { banned: true, reason: '', customMessage: null, expiresAt: null } })
        driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
        driver.emit({ kind: 'event', name: 'playerReady' })
        await waitFor(() => expect(h.session().platformBan.notice).not.toBeNull())
      }
      act(() => h.session().logout())
      await waitFor(() => expect(h.session().phase).toBe('login'))
      driver.clearSent()
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: !accepted, newProfile: false })
      if (!accepted) {
        await waitFor(() => expect(driver.sentOf('acceptWelcome')).toHaveLength(1))
        driver.emit({ kind: 'welcomeAccepted', ok: true })
      }
      await waitFor(() => expect(h.session().phase).toBe('entering'))
      // With the terms already accepted the engine retries the link itself.
      if (driver instanceof LaunchRecordingDriver) expect(driver.hosts).toHaveLength(1)
      expect(driver.sentOf('teleport')).toHaveLength(accepted ? 0 : 1)
      if (!accepted) expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 4, y: -2 })
    })
  })

  it.each([
    { native: false, preview: false },
    { native: false, preview: true },
    { native: true, preview: false }
  ])('retries a released link after signing out before arrival (native $native, preview requested $preview)', async ({ native, preview }) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=4,-2' + (preview ? '&preview' : ''), async () => {
      const driver = native ? manual() : new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      await waitFor(() => expect(driver.sentOf('acceptWelcome')).toHaveLength(1))
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(driver.sentOf('teleport')).toHaveLength(1))
      const first = driver.last('teleport')!
      act(() => h.session().logout())
      await waitFor(() => expect(h.session().phase).toBe('login'))
      driver.clearSent()
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 4, y: -2 }))
      driver.emit({ kind: 'travelResult', travelId: first.travelId!, realm: first.realm!, ok: false, message: 'superseded' })
      driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      expect(driver.sentOf('teleport')).toHaveLength(1)
      expect(h.session().travellingTo).toBe('club.dcl.eth')
      expect(h.session().travelError).toBeNull()
    })
  })

  it.each([
    { native: false, liftedFirst: false },
    { native: true, liftedFirst: false },
    { native: false, liftedFirst: true },
    { native: true, liftedFirst: true }
  ])('retries a welcome World trip once when a platform ban lifts (native $native, lift before refusal $liftedFirst)', async ({ native, liftedFirst }) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=4,-2', async () => {
      const driver = native ? manual() : new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      await waitFor(() => expect(driver.sentOf('acceptWelcome')).toHaveLength(1))
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      await waitFor(() => expect(driver.sentOf('teleport')).toHaveLength(1))
      const trip = driver.last('teleport')!
      const notice = (banned: boolean) => driver.emit({ kind: 'platformBan', ban: { banned, reason: '', customMessage: null, expiresAt: null } })
      const refuse = (travelId: number) =>
        driver.emit({ kind: 'travelResult', travelId, realm: trip.realm!, ok: false, message: PLATFORM_BANNED_REFUSAL })
      notice(true)
      // While the World is held, a ready player and a hidden scene loader need not mean arrival.
      driver.emit({ kind: 'event', name: 'playerReady' })
      driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
      // The stream and the trip's answer can arrive in either order.
      if (liftedFirst) notice(false)
      refuse(trip.travelId!)
      if (!liftedFirst) {
        expect(h.session().phase).toBe('entering')
        expect(driver.sentOf('teleport')).toHaveLength(1)
        notice(false)
      }
      await waitFor(() => expect(driver.sentOf('teleport')).toHaveLength(2))
      expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 4, y: -2 })
      expect(h.session().platformBan.travelRefused).toBe(false)
      notice(false)
      expect(driver.sentOf('teleport')).toHaveLength(2)
      notice(true)
      refuse(driver.last('teleport')!.travelId!)
      act(() => h.session().map.changeRealm('other.dcl.eth'))
      notice(false)
      expect(driver.sentOf('teleport')).toHaveLength(2)
      expect(h.session().travellingTo).toBe('other.dcl.eth')
    })
  })

  it.each([false, true])('ignores a welcome acceptance after sign-out or before the next welcome (native %s)', async (native) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=4,-2', async () => {
      const driver = native ? manual() : new LaunchRecordingDriver(false)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: true, newProfile: false })
      await waitFor(() => expect(driver.sentOf('acceptWelcome')).toHaveLength(1))
      act(() => h.session().logout())
      await waitFor(() => expect(h.session().phase).toBe('login'))
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      expect(driver.sentOf('teleport')).toHaveLength(0)
      driver.clearSent()
      await signIn(h)
      driver.emit({ kind: 'welcomeAccepted', ok: true })
      expect(driver.sentOf('teleport')).toHaveLength(0)
      expect(h.session().welcome.pending).toBe(true)
      driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(driver.last('teleport')).toMatchObject({ realm: 'club.dcl.eth', x: 4, y: -2 }))
    })
  })

  it.each([
    { native: false, outcome: 'refused' },
    { native: true, outcome: 'refused' },
    { native: false, outcome: 'replaced' },
    { native: true, outcome: 'replaced' },
    { native: false, outcome: 'direct link replaced' },
    { native: true, outcome: 'direct link replaced' },
    { native: false, outcome: 'arrived' },
    { native: true, outcome: 'arrived' }
  ])('returns to the lobby on the next login after a World link ends (native $native, $outcome)', async ({ native, outcome }) => {
    const direct = outcome === 'arrived' || outcome === 'direct link replaced'
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await withUrl('/?realm=club.dcl.eth&position=4,-2', async () => {
      const driver = native ? manual() : new LaunchRecordingDriver(direct)
      const h = renderSession({ userId: null }, driver)
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: !direct, newProfile: false })
      if (!direct) {
        await waitFor(() => expect(driver.sentOf('acceptWelcome')).toHaveLength(1))
        driver.emit({ kind: 'welcomeAccepted', ok: true })
        await waitFor(() => expect(driver.sentOf('teleport')).toHaveLength(1))
      }
      if (outcome === 'arrived') {
        driver.emit({ kind: 'event', name: 'playerReady' })
        driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
        await waitFor(() => expect(h.session().phase).toBe('world'))
      } else if (outcome === 'refused') {
        const go = driver.last('teleport')!
        driver.emit({ kind: 'travelResult', travelId: go.travelId!, realm: go.realm!, ok: false, message: 'cancelled' })
      } else {
        act(() => h.session().map.changeRealm('other.dcl.eth'))
        expect(h.session().travellingTo).toBe('other.dcl.eth')
      }
      act(() => h.session().logout())
      await waitFor(() => expect(h.session().phase).toBe('login'))
      driver.clearSent()
      await signIn(h)
      driver.emit({ kind: 'welcome', terms: false, newProfile: false })
      await waitFor(() => expect(h.session().phase).toBe('lobby'))
      expect(driver.sentOf('teleport')).toHaveLength(0)
    })
  })

  it('forgets the page on sign-out', async () => {
    const h = renderSession(undefined, manual())
    await signIn(h)
    h.driver.emit({ kind: 'welcome', terms: true, newProfile: true })
    await waitFor(() => expect(h.session().phase).toBe('welcome'))
    act(() => h.session().logout())
    await waitFor(() => expect(h.session().phase).toBe('login'))
    expect(h.session().welcome.terms).toBe(false)
  })
})
