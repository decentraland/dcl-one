// The Shop and claim-a-NAME links of the HUD's other surfaces (the Backpack, a photo, the name editor, the communities'
// NAME gate), where the session offers the in-world Shop's openers: each opens the Shop, on its home, on Names or on the
// item, once the popups it sat in are gone, and opens no web page. Without the openers each keeps its web page: the
// Backpack's and the NAME gate's below, the name editor's and a photo's in their own tests (passport.container,
// photoDetail).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { pending } from '@explorer-core/lib/analytics'
import type { GalleryPhoto, GalleryPhotoMeta, Profile, Wearable } from '@explorer-core/engine/protocol'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import { openCommunityCreateModal } from '../../features/communities/CommunityCreateModal'
import { PhotoDetail } from '../../features/gallery/PhotoDetail'
import { openNameEdit } from '../../features/profile/NameEditModal'
import { openPassport } from '../../features/profile/Passport'
import { receiveProfile, setProfileRequester } from '../../features/session/profileStore'
import { SessionProvider } from '../../features/session/SessionContext'
import type { EngineSession } from '../../features/session/useEngineSession'
import { PopupHost, hasOpenPopup, openPopup, resetPopups } from '../../design'
import { fakeProfileState, fakeSession } from '../harness'

// A Polygon collection item, the kind the in-world Shop's catalogue lists, and one of another kind.
const LISTED = 'urn:decentraland:matic:collections-v2:0xa42e166edac870aa5351b098ae6458d39ca0fca6:0'
const UNLISTED = 'urn:decentraland:ethereum:collections-v1:mf_sammichgamer:mf_animehair'
const WEB_NAMES = 'https://decentraland.org/marketplace/names/claim'

type InWorld = EngineSession & { shop: { openSection: ReturnType<typeof vi.fn>; openItem: ReturnType<typeof vi.fn> } }

/** A session on a host that runs the in-world Shop. */
function inWorldSession(): InWorld {
  const session = fakeSession()
  return { ...session, shop: { ...session.shop, openSection: vi.fn(), openItem: vi.fn() } } as InWorld
}

let webPage: ReturnType<typeof vi.fn>
let queuedBefore = 0
const sent = (): string[] => pending().slice(queuedBefore).map((e) => e.event)

beforeEach(() => {
  webPage = vi.fn()
  vi.stubGlobal('open', webPage)
  queuedBefore = pending().length
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  resetPopups()
})

function renderBackpack(session: EngineSession): void {
  render(
    <SessionProvider value={session}>
      <BackpackPage backpack={{ ...session.backpack, open: true }} emotes={session.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />
    </SessionProvider>
  )
}

describe('the Backpack on a host with the in-world Shop', () => {
  it("SHOP opens the Shop's home", async () => {
    const session = inWorldSession()
    renderBackpack(session)
    await userEvent.click(screen.getByRole('button', { name: 'SHOP' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('overview'))
    expect(webPage).not.toHaveBeenCalled()
  })

  it("an empty category points to the Shop with a button that opens its home, in place of the Marketplace's link", async () => {
    const session = inWorldSession()
    renderBackpack(session)
    fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
    // the top bar has a Shop button of its own
    const empty = screen.getByText(/There are no items in this category\./)
    expect(screen.queryByRole('link', { name: 'Marketplace' })).toBeNull()
    await userEvent.click(within(empty).getByRole('button', { name: 'Shop' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('overview'))
    expect(webPage).not.toHaveBeenCalled()
  })

  it("the outfits banner's GET A NAME opens the Shop's Names", async () => {
    const session = inWorldSession()
    renderBackpack(session)
    await userEvent.click(screen.getByRole('tab', { name: 'Saved Outfits' }))
    expect(screen.queryByRole('link', { name: 'GET A NAME' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'GET A NAME' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('names'))
    expect(sent()).toContain('outfit_click_name')
    expect(webPage).not.toHaveBeenCalled()
  })
})

describe("a photo's BUY on a host with the in-world Shop", () => {
  const photos: GalleryPhoto[] = [{ id: 'a', url: 'https://img/a.jpg', dateTime: '1709856000', isPublic: true }]
  const ALICE = '0x00000000000000000000000000000000000a11ce'
  const meta = (urn: string): GalleryPhotoMeta => ({
    dateTime: '1709856000',
    userName: 'Mojito',
    userAddress: '0xme',
    sceneName: 'Genesis Plaza',
    x: 0,
    y: -2,
    realm: 'main',
    people: [{ address: ALICE, name: 'Alice', wearables: [urn] }]
  })
  const wearable = (urn: string): Wearable => ({ urn, name: 'Neon Tiara', rarity: 'legendary', category: 'tiara', equipped: true, shopUrl: 'https://decentraland.org/shop/item/0xa42e/0' })

  /** The viewer as a popup over the HUD, as its openers show it. */
  async function pressBuy(session: InWorld, urn: string): Promise<ReturnType<typeof vi.fn>> {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const closed = vi.fn()
    render(
      <SessionProvider value={session}>
        <PopupHost />
      </SessionProvider>
    )
    act(() => {
      openPopup(
        (close) => (
          <PhotoDetail
            photos={photos}
            index={0}
            meta={meta(urn)}
            canEdit={false}
            onIndex={vi.fn()}
            onLoadMeta={vi.fn()}
            loadWearables={vi.fn(async () => [wearable(urn)])}
            onClose={close}
            onJumpIn={vi.fn()}
          />
        ),
        { backdropClickCloses: false, onClose: closed }
      )
    })
    await userEvent.click(screen.getByRole('button', { name: "Show Alice's wearables" }))
    await userEvent.click(await screen.findByRole('button', { name: 'Buy Neon Tiara' }))
    await act(async () => vi.advanceTimersByTime(300))
    return closed
  }

  it('closes the photo and opens the Shop on a Polygon collection item', async () => {
    const session = inWorldSession()
    const closed = await pressBuy(session, LISTED)
    await waitFor(() => expect(session.shop.openItem).toHaveBeenCalledWith(LISTED, 'wearable'))
    expect(closed).toHaveBeenCalledTimes(1)
    expect(hasOpenPopup()).toBe(false)
    expect(webPage).not.toHaveBeenCalled()
    expect(sent()).toContain('photo_to_marketplace')
  })

  it('opens the web page of an item of any other kind, the photo left open', async () => {
    const session = inWorldSession()
    const closed = await pressBuy(session, UNLISTED)
    expect(webPage).toHaveBeenCalledWith('https://decentraland.org/shop/item/0xa42e/0', '_blank', 'noopener')
    expect(session.shop.openItem).not.toHaveBeenCalled()
    expect(closed).not.toHaveBeenCalled()
    expect(hasOpenPopup()).toBe(true)
  })
})

describe('the claim-a-NAME buttons on a host with the in-world Shop', () => {
  function renderHud(session: InWorld): void {
    render(
      <SessionProvider value={session}>
        <PopupHost />
      </SessionProvider>
    )
  }

  it("the name editor's Get a NAME closes it and opens the Shop's Names", async () => {
    const session = inWorldSession()
    session.profile = fakeProfileState({ data: { address: '0xbeef7cd7', name: 'bevyboy#7cd7', hasClaimedName: false, isGuest: false }, ownedNames: [] })
    renderHud(session)
    act(() => {
      openNameEdit()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Get a NAME' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('names'))
    expect(hasOpenPopup()).toBe(false)
    expect(sent()).toContain('name_claim_requested')
    expect(webPage).not.toHaveBeenCalled()
  })

  it("the communities' NAME gate's GET A NAME closes it and opens the Shop's Names", async () => {
    const session = inWorldSession()
    renderHud(session)
    act(() => {
      openCommunityCreateModal(false, vi.fn())
    })
    await userEvent.click(screen.getByRole('button', { name: 'GET A NAME' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('names'))
    expect(screen.queryByRole('dialog', { name: 'Get a NAME' })).toBeNull()
    expect(webPage).not.toHaveBeenCalled()
  })

  it('leaves the Shop closed when a popup below keeps itself', async () => {
    const session = inWorldSession()
    session.profile = fakeProfileState({ data: { address: '0xbeef7cd7', name: 'bevyboy#7cd7', hasClaimedName: false, isGuest: false }, ownedNames: [] })
    renderHud(session)
    const keep = vi.fn(async () => false)
    act(() => {
      openPopup(() => <div>unsaved edits</div>, { confirmClose: keep })
      openNameEdit()
    })
    await userEvent.click(screen.getByRole('button', { name: 'Get a NAME' }))
    await waitFor(() => expect(keep).toHaveBeenCalledTimes(1))
    // the popup's answer has been taken: a Shop opened in spite of it would have opened by now
    await act(async () => {})
    expect(screen.getByText('unsaved edits')).toBeInTheDocument()
    expect(session.shop.openSection).not.toHaveBeenCalled()
    expect(webPage).not.toHaveBeenCalled()
  })

  it('asks before a passport with unsaved edits is left, and opens the Shop only on Discard', async () => {
    const me: Profile = { address: '0xme', name: 'Me#1234', picture: 'a.png', hasClaimedName: false, isGuest: false, description: 'gm' }
    setProfileRequester(vi.fn())
    // the equipped items' sale lookup: nothing is on sale, and no request leaves the test
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [] })))
    receiveProfile(me.address, me)
    const session = inWorldSession()
    session.profile = fakeProfileState({ data: me })
    renderHud(session)
    act(() => {
      openPassport(me.address)
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Edit profile' }))
    await userEvent.type(screen.getByLabelText('About me'), '!')
    const claimFromEditor = async (): Promise<void> => {
      await userEvent.click(screen.getByRole('button', { name: 'Get a NAME' }))
      const editor = (await screen.findByText('Edit username')).closest('[role="dialog"]') as HTMLElement
      await userEvent.click(within(editor).getByRole('button', { name: 'Get a NAME' }))
    }

    await claimFromEditor()
    expect(await screen.findByText('Discard changes?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await act(async () => {})
    expect(session.shop.openSection).not.toHaveBeenCalled()
    expect(screen.getByLabelText('About me')).toBeInTheDocument()

    await claimFromEditor()
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(session.shop.openSection).toHaveBeenCalledWith('names'))
    expect(hasOpenPopup()).toBe(false)
    expect(webPage).not.toHaveBeenCalled()
  })
})

describe('the same links on a host without the in-world Shop', () => {
  it("the Backpack's SHOP opens the web Shop in a new tab", async () => {
    renderBackpack(fakeSession())
    await userEvent.click(screen.getByRole('button', { name: 'SHOP' }))
    expect(webPage).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/decentraland\.org\/shop\?utm_source=/), '_blank', 'noopener')
  })

  it("the outfits banner's GET A NAME is a link to the web page where a NAME is claimed", async () => {
    renderBackpack(fakeSession())
    await userEvent.click(screen.getByRole('tab', { name: 'Saved Outfits' }))
    expect(screen.queryByRole('button', { name: 'GET A NAME' })).toBeNull()
    const link = screen.getByRole('link', { name: 'GET A NAME' })
    expect(link).toHaveAttribute('href', WEB_NAMES)
    expect(link).toHaveAttribute('target', '_blank')
  })

  it("the communities' NAME gate's GET A NAME opens that page in a new tab, the gate left open", async () => {
    render(
      <SessionProvider value={fakeSession()}>
        <PopupHost />
      </SessionProvider>
    )
    act(() => {
      openCommunityCreateModal(false, vi.fn())
    })
    await userEvent.click(screen.getByRole('button', { name: 'GET A NAME' }))
    expect(webPage).toHaveBeenCalledWith(WEB_NAMES, '_blank', 'noopener')
    expect(screen.getByRole('dialog', { name: 'Get a NAME' })).toBeInTheDocument()
  })
})
