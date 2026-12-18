// DOMAIN: the realm the minimap links to and jumps back from (`minimap.linkRealm`), read from the
// realm report alone: Genesis City by the map it advertises, a world by its name, nothing for a
// scene preview or a realm of any other kind, whatever the scene reports say.
import { describe, expect, it } from 'vitest'
import { act } from '@testing-library/react'
import { DEFAULT_REALM } from '@hud-host'
import { GENESIS_SATELLITE_VIEW } from '@explorer-core/features/map/atlas'
import { enterAsGuest, renderSession } from '../harness'

type Harness = ReturnType<typeof renderSession>

const linkRealm = (h: Harness): string | null => h.session().minimap.linkRealm

describe("the minimap's realm", () => {
  it('is Genesis City where the realm advertises its map, and a world by its name', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'main', satelliteView: GENESIS_SATELLITE_VIEW, preview: false }))
    expect(linkRealm(h)).toBe(DEFAULT_REALM)

    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'Boedo.dcl.eth', satelliteView: null, preview: false }))
    expect(linkRealm(h)).toBe('boedo.dcl.eth')

    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'https://worlds.example/world/mana.dcl.eth', satelliteView: null }))
    expect(linkRealm(h)).toBe('mana.dcl.eth')
  })

  it('is Genesis City by the kind of realm the engine reports, whether or not it advertises a map', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    // a node that leaves the satellite map out of its /about, as dcl.dev did after dcl-one-infra#239
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'dcl-one-poc', baseUrl: 'https://dcl.dev/content/', satelliteView: null, realmKind: 'genesisCity', preview: false }))
    expect(linkRealm(h)).toBe(DEFAULT_REALM)
    expect(h.session().minimap.realmKind).toBe('genesisCity')

    // the kind decides, not the map: a world that advertises Genesis City's is a world
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'boedo.dcl.eth', satelliteView: GENESIS_SATELLITE_VIEW, realmKind: 'world', preview: false }))
    expect(linkRealm(h)).toBe('boedo.dcl.eth')

    // a project being developed, and a realm the engine has not set yet, are neither
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'http://localhost:8000', satelliteView: null, realmKind: 'local', preview: false }))
    expect(linkRealm(h)).toBeNull()
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'main', satelliteView: GENESIS_SATELLITE_VIEW, realmKind: null }))
    expect(linkRealm(h)).toBeNull()
  })

  it("is the world of the realm's address where the realm goes by another name", async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'arca', baseUrl: 'https://worlds.example/worlds-content-server/world/arca.dcl.eth', satelliteView: null, preview: false }))
    expect(linkRealm(h)).toBe('arca.dcl.eth')

    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'boedo.dcl.eth', baseUrl: 'https://worlds.example/world', satelliteView: null, preview: false }))
    expect(linkRealm(h)).toBe('boedo.dcl.eth')

    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'arca', baseUrl: 'https://realm.example', satelliteView: null, preview: false }))
    expect(linkRealm(h)).toBeNull()
  })

  it('is none in a scene preview and in a realm that is neither', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'boedo.dcl.eth', satelliteView: null, preview: true }))
    expect(linkRealm(h)).toBeNull()

    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'http://localhost:8000', satelliteView: null, preview: false }))
    expect(linkRealm(h)).toBeNull()
  })

  it('keeps the world through scene reports that name no realm or another one', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.driver.emit({ kind: 'realmInfo', realm: 'boedo.dcl.eth', satelliteView: null, preview: false }))
    act(() => h.driver.emit({ kind: 'sceneInfo', title: 'Arena', parcel: { x: 0, y: 0 }, scene: 'bafyarena', realm: '', genesis: false, preview: false }))
    expect(linkRealm(h)).toBe('boedo.dcl.eth')

    // the realm the player just left, reported with the parcel they landed on
    act(() => h.driver.emit({ kind: 'sceneInfo', title: 'Genesis Plaza', parcel: { x: 0, y: 0 }, scene: 'bafyplaza', realm: 'main', genesis: true, preview: false }))
    expect(linkRealm(h)).toBe('boedo.dcl.eth')
  })
})
