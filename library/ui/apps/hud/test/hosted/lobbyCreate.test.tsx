// DOMAIN: Create over the startup lobby, in the real HUD: it opens with the world still held (the lobby's button, a new
// account, an `?editor` link), a scene opened from it is what enters the world, and leaving that scene, or one that never
// finished opening, comes back here. The editor's host is the real one; the test answers its trips for the engine.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { loadEditor, type DclEditorHostV1 } from '@explorer-core/features/editorHost/host/host'
import { ToastHost, resetPopups } from '../../design'
import { signOutOfWorld } from '../../features/gate/signOutOfWorld'
import { EditorOffered } from '../../features/editorHost/EditorOffered'
import { LobbyHome } from '../../features/lobby/LobbyHome'
import { SessionProvider } from '../../features/session/SessionContext'
import { SIGNING_IN_PICK } from '../../features/session/useEngineSession'
import { enterAsGuest, fakeSession, renderSettled, type Harness } from '../harness'
import { forgetSession, renderHud } from '../hudApp'

// The App reads its entry url as it loads: jsdom is no browser the engine runs on, so the gate is skipped.
vi.hoisted(() => history.replaceState(null, '', '/?nogate=1&editor-features=experimental'))

vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)
// the editor package is not served here
vi.mock('../../features/editorHost/EditorHost', () => ({ default: () => null }))
// it reloads the page
vi.mock('../../features/gate/signOutOfWorld', () => ({ signOutOfWorld: vi.fn() }))

afterEach(() => {
  act(() => resetPopups())
  forgetSession()
  trips.length = 0
  vi.mocked(signOutOfWorld).mockClear()
  vi.unstubAllGlobals()
})

/** The editor's trips the engine has not answered, in order. */
const trips: { realm: string; arrive: () => void; fail: () => void }[] = []
let hosted: Harness
/** The editor's host over `h`'s session. A page publishes it once, so it asks for the latest harness. */
function editorHost(h: Harness, sceneJson: () => Promise<Response> = async () => new Response(null, { status: 404 })): DclEditorHostV1 {
  hosted = h
  // only the preview's scene.json, which says whether the scene runs its own server
  const fetched = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes('/preview/') ? sceneJson() : fetched(input, init)))
  void loadEditor(
    { base: 'https://cdn.example/editor/', editorJsIntegrity: null, editorSceneEntity: null, services: { projects: null, worldsContent: '' } },
    '/',
    {
      busSession: '',
      defaultRealm: 'main',
      features: { experimental: true, advanced: false },
      engineConsole: async () => '',
      identity: () => ({ address: null, isGuest: true }),
      login: async () => null,
      confirmDeployment: async () => false,
      confirmUndeploy: async () => false,
      setMode: (mode) => hosted.session().editor.setMode(mode),
      showCreatePage: (open) => hosted.session().create.show(open),
      travel: (realm) =>
        hosted.session().editor.travel(
          () => new Promise((arrive, reject) => trips.push({ realm, arrive, fail: () => reject(new Error('no such realm')) }))
        ),
      returnToLobby: () => hosted.session().editor.returnToLobby(),
      scene: async () => {}
    },
    false
  ).catch(() => {})
  return (window as Window & { __dclEditorHost?: DclEditorHostV1 }).__dclEditorHost!
}

/** Opens a scene as the editor does; `error` is the message it failed with, null while it has not. */
async function openScene(host: DclEditorHostV1, id = 'my-scene'): Promise<{ error: string | null }> {
  const opening: { error: string | null } = { error: null }
  await act(async () => {
    hosted.session().create.show(false)
    host.openPreview(id, '0,0').catch((e: Error) => (opening.error = e.message))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return opening
}
const backToScenes = (host: DclEditorHostV1): Promise<void> => act(async () => host.openCreatePage())
const inTheLobby = (h: Harness): void => {
  expect(h.session().phase).toBe('lobby')
  expect(h.session().create.open).toBe(true)
  expect(travels(h)).toBe(0)
}
async function signOut(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: /guest|test/i, expanded: false }))
  fireEvent.click(within(screen.getByRole('menu', { name: 'Profile menu' })).getByRole('menuitem', { name: 'Sign Out' }))
  fireEvent.click(within(await screen.findByRole('dialog', { name: 'Sign out?' })).getByRole('button', { name: 'Sign Out' }))
}

async function startupLobby(): Promise<Harness> {
  const h = renderHud()
  await waitFor(() => expect(h.session()).not.toBeNull())
  await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
  act(() => h.session().login.exploreAsGuest())
  await waitFor(() => expect(h.session().phase).toBe('lobby'))
  await waitFor(() => expect(h.session().login.busy).toBe(false))
  return h
}

const loaded = (h: Harness): void => {
  h.driver.emit({ kind: 'event', name: 'playerReady' })
  h.driver.emit({ kind: 'sceneLoading', state: { visible: false, realmConnected: true, title: '', pendingAssets: null } })
}
const travels = (h: Harness): number => h.driver.sentOf('teleport').length + h.driver.sentOf('changeRealm').length

describe('Create from the lobby', () => {
  it('opens over the startup lobby without entering the world, and closes back to it', async () => {
    const h = await startupLobby()
    fireEvent.click(await screen.findByRole('button', { name: 'Create with AI' }))
    await waitFor(() => expect(h.session().create.open).toBe(true))
    expect(h.session().phase).toBe('lobby')
    act(() => h.session().create.show(false))
    expect(h.session().phase).toBe('lobby')
    expect(travels(h)).toBe(0)
  })

  it('enters the world with the scene the editor opens, and comes back to the lobby without a travel', async () => {
    const h = await startupLobby()
    act(() => h.session().create.show(true))
    let arrived = (): void => {}
    let opening = Promise.resolve()
    act(() => {
      opening = h.session().editor.travel(() => new Promise((resolve) => (arrived = resolve)))
    })
    expect(h.session().phase).toBe('entering')
    await act(async () => {
      arrived()
      await opening
      loaded(h)
    })
    await waitFor(() => expect(h.session().phase).toBe('world'))
    let returned = false
    act(() => {
      returned = h.session().editor.returnToLobby()
    })
    expect(returned).toBe(true)
    expect(h.session().phase).toBe('lobby')
    expect(travels(h)).toBe(0)
  })

  it('leaves a scene that could not be opened for the lobby, not for Genesis Plaza', async () => {
    const h = await startupLobby()
    const host = editorHost(h)
    const opening = await openScene(host)
    await act(async () => trips[0].fail())
    expect(opening.error).toBe('no such realm')
    expect(h.session().phase).toBe('lobby')
    await backToScenes(host)
    inTheLobby(h)
    expect(trips).toHaveLength(1)
  })

  it.each(['arrive', 'fail'] as const)('leaves a scene still loading for the lobby, and stays there when its trip ends late (%s)', async (end) => {
    const h = await startupLobby()
    const host = editorHost(h)
    await openScene(host)
    expect(h.session().phase).toBe('entering')
    await backToScenes(host)
    inTheLobby(h)
    await act(async () => trips[0][end]())
    inTheLobby(h)
    expect(trips).toHaveLength(1)
  })

  it('does not travel to a scene left while its server was still starting', async () => {
    const h = await startupLobby()
    let answer = (_: Response): void => {}
    const host = editorHost(h, () => new Promise((resolve) => (answer = resolve)))
    const opening = await openScene(host)
    await backToScenes(host)
    await act(async () => {
      answer(new Response(null, { status: 404 }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(opening.error).toBe('openPreview: superseded')
    expect(trips).toHaveLength(0)
    inTheLobby(h)
  })

  it('follows the last scene opened when an earlier trip fails under it', async () => {
    const h = await startupLobby()
    const host = editorHost(h)
    await openScene(host, 'first')
    await openScene(host, 'second')
    await act(async () => trips[0].fail())
    expect(h.session().phase).toBe('entering')
    await act(async () => trips[1].arrive())
    act(() => loaded(h))
    await waitFor(() => expect(h.session().phase).toBe('world'))
    await backToScenes(host)
    inTheLobby(h)
  })

  it('shows the second scene opened as loading too, not the first one behind it', async () => {
    const h = await startupLobby()
    const host = editorHost(h)
    await openScene(host, 'first')
    await act(async () => trips[0].arrive())
    act(() => loaded(h))
    await waitFor(() => expect(h.session().phase).toBe('world'))
    await backToScenes(host)
    await openScene(host, 'second')
    expect(h.session().phase).toBe('entering')
    await act(async () => trips[1].arrive())
    await waitFor(() => expect(h.session().phase).toBe('world'))
  })

  it("stays in the lobby when a travel of the HUD's own, left waiting in the scene, ends late", async () => {
    const h = await startupLobby()
    const host = editorHost(h)
    await openScene(host)
    await act(async () => trips[0].arrive())
    act(() => loaded(h))
    await waitFor(() => expect(h.session().phase).toBe('world'))
    act(() => h.session().map.changeRealm('boedo.dcl.eth'))
    const { travelId } = h.driver.last('changeRealm')!
    await backToScenes(host)
    expect(h.session().phase).toBe('lobby')
    act(() => h.driver.emit({ kind: 'travelResult', travelId: travelId!, realm: 'boedo.dcl.eth', ok: true }))
    expect(h.session().phase).toBe('lobby')
    expect(h.session().create.open).toBe(true)
  })

  it('signs out by loading the page again once a scene was opened, as the engine keeps the account with a realm loaded', async () => {
    const h = await startupLobby()
    const host = editorHost(h)
    await openScene(host)
    await act(async () => trips[0].arrive())
    act(() => loaded(h))
    await backToScenes(host)
    act(() => h.session().create.show(false))
    await signOut()
    await waitFor(() => expect(signOutOfWorld).toHaveBeenCalledTimes(1))
    expect(h.driver.logouts).toEqual([])
  })

  it('signs out in place while no scene was opened', async () => {
    const h = await startupLobby()
    await signOut()
    await waitFor(() => expect(h.driver.logouts).toEqual([true]))
    expect(signOutOfWorld).not.toHaveBeenCalled()
  })

  it('leaves nothing of a trip to the next sign-in', async () => {
    const h = await startupLobby()
    await openScene(editorHost(h))
    act(() => h.session().logout())
    await act(async () => trips[0].arrive())
    expect(h.session().phase).toBe('login')
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
  })

  it('closes with Cancel, back to the lobby', async () => {
    const h = await startupLobby()
    act(() => h.session().create.show(true))
    expect(h.session().lobbyData.covered).toBe(true)
    h.driver.emit({ kind: 'systemAction', action: 'Cancel', pressed: true })
    expect(h.session().create.open).toBe(false)
    expect(h.session().phase).toBe('lobby')
  })

  it('takes a new account to Create, not to Genesis Plaza', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    h.driver.welcome = { terms: true, newProfile: true }
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
    act(() => h.session().welcome.accept('Newcomer'))
    act(() => h.driver.emit({ kind: 'welcomeAccepted', ok: true }))
    await waitFor(() => expect(h.session().phase).toBe('lobby'))
    expect(h.session().create.open).toBe(true)
    expect(travels(h)).toBe(0)
  })

  it('leaves a new account on the place its link names, without Create over it', async () => {
    const entry = location.search
    history.replaceState(null, '', `${entry}&position=10,20`)
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    history.replaceState(null, '', entry)
    h.driver.welcome = { terms: true, newProfile: true }
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
    act(() => h.session().welcome.accept('Newcomer'))
    act(() => h.driver.emit({ kind: 'welcomeAccepted', ok: true }))
    await waitFor(() => expect(h.driver.last('teleport')).toMatchObject({ x: 10, y: 20 }))
    expect(h.session().create.open).toBe(false)
  })

  it('takes a new account into the world where the page has no editor to open', async () => {
    const entry = location.search
    history.replaceState(null, '', `${entry}&mock=1`)
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    history.replaceState(null, '', entry)
    await waitFor(() => expect(h.session().login.status).not.toBe('loading'))
    h.driver.welcome = { terms: true, newProfile: true }
    act(() => h.session().login.exploreAsGuest())
    await waitFor(() => expect(h.session().welcome.newProfile).toBe(true))
    act(() => h.session().welcome.accept('Newcomer'))
    act(() => h.driver.emit({ kind: 'welcomeAccepted', ok: true }))
    await waitFor(() => expect(travels(h)).toBe(1))
    expect(h.session().create.open).toBe(false)
  })

  it('does not open Create after an ordinary Jump In', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await enterAsGuest(h)
    expect(h.session().create.open).toBe(false)
  })

  it('takes the in-world lobby’s place', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await enterAsGuest(h)
    act(() => h.session().lobbyPage.toggle())
    fireEvent.click(await screen.findByRole('button', { name: 'Create with AI' }))
    await waitFor(() => expect(h.session().create.open).toBe(true))
    expect(h.session().lobbyPage.open).toBe(false)
  })

  it('takes the in-world lobby’s place from the navigation’s Create tab too', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    await enterAsGuest(h)
    act(() => h.session().lobbyPage.toggle())
    act(() => h.session().map.toggle())
    act(() => h.session().create.toggle())
    expect(h.session().create.open).toBe(true)
    expect(h.session().lobbyPage.open).toBe(false)
    act(() => h.session().create.toggle())
    expect(h.session().create.open).toBe(false)
  })

  it('is offered only where the page has the editor, and says why while the sign-in still runs', async () => {
    const session = fakeSession()
    session.login.busy = true
    const view = (offered: boolean): React.JSX.Element => (
      <SessionProvider value={session}>
        <EditorOffered.Provider value={offered}>
          <LobbyHome onPick={session.pickDestination} setEngineViewport={session.setEngineViewport} />
          <ToastHost />
        </EditorOffered.Provider>
      </SessionProvider>
    )
    const { rerender } = await renderSettled(view(false))
    expect(screen.queryByRole('button', { name: 'Create with AI' })).toBeNull()
    rerender(view(true))
    fireEvent.click(screen.getByRole('button', { name: 'Create with AI' }))
    expect(await screen.findByText(SIGNING_IN_PICK)).toBeInTheDocument()
    expect(session.create.show).not.toHaveBeenCalled()
  })
})
