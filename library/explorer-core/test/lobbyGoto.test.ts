import { describe, expect, it } from 'vitest'
import { isDestination, isGenesisTerrainParcel, isWorldName, isWorldParcel, parseGotoTarget, randomParcel, worldName, worldOfRealm, worldOfRealmReport } from '../features/lobby/goto'

describe('lobby go to', () => {
  it.each(['3,-5', '3, -5', 'mana.dcl.eth/3,-5', 'eax', '3', 'random', 'crowd', 'crowd.dcl.eth', 'name.eth', 'my-world.eth', 'a-b-c.eth', 'your.world.eth', 'your.world.eth/3,-5', 'mana.dcl.eth/140,0', 'mana.dcl.eth/-150,150', '152,0', '-151,0', 'Name.DCL.ETH', 'My-World.ETH'])('accepts %s', (text) => {
    expect(isDestination(text)).toBe(true)
  })

  it.each(['1000,-500', '3,-5,7', 'my-world.dcl.eth', 'your.world.dcl.eth', 'your..eth', 'my-world', 'foo bar', 'mana.dcl.eth/', '3,-5/door', 'eax/spawn', 'mana.dcl.eth/3,-5/spawn', 'mana.dcl.eth/200,0', 'mana.dcl.eth/0,-151', '-153,0', '166,0'])('rejects %s', (text) => {
    expect(isDestination(text)).toBe(false)
  })

  it('reads every form', () => {
    expect(parseGotoTarget('3,-5')).toMatchObject({ world: null, parcel: { x: 3, y: -5 }, spawnPoint: null })
    expect(parseGotoTarget('3,-5/door')).toMatchObject({ world: null, parcel: { x: 3, y: -5 }, spawnPoint: 'door' })
    expect(parseGotoTarget('mana/1,2')).toMatchObject({ world: 'mana', parcel: { x: 1, y: 2 }, spawnPoint: null })
    expect(parseGotoTarget('mana/door')).toMatchObject({ world: 'mana', parcel: null, spawnPoint: 'door' })
    expect(parseGotoTarget('mana/1,2/door')).toMatchObject({ world: 'mana', parcel: { x: 1, y: 2 }, spawnPoint: 'door' })
    expect(parseGotoTarget('random').random).toBe(true)
    expect(parseGotoTarget('crowd').crowd).toBe(true)
  })

  it("bounds a world's parcels, the same on every side", () => {
    expect(isWorldParcel(-150, 150)).toBe(true)
    expect(isWorldParcel(151, 0)).toBe(false)
    expect(isWorldParcel(0, -151)).toBe(false)
  })

  it("bounds Genesis City's terrain: the rectangle around its map with a border of two parcels", () => {
    for (const [x, y] of [[-152, -152], [165, 160], [152, 0], [0, 160], [-151, 158]]) expect(isGenesisTerrainParcel(x, y)).toBe(true)
    for (const [x, y] of [[-153, 0], [166, 0], [0, -153], [0, 161]]) expect(isGenesisTerrainParcel(x, y)).toBe(false)
  })

  it('completes short world names', () => {
    expect(worldName('mana')).toBe('mana.dcl.eth')
    expect(worldName('mana.dcl.eth')).toBe('mana.dcl.eth')
    expect(worldName('name.eth')).toBe('name.eth')
    expect(worldName('Name.DCL.ETH')).toBe('name.dcl.eth')
    expect(worldName('Mana')).toBe('mana.dcl.eth')
  })

  it("tells a world's name from other text", () => {
    for (const name of ['mana', 'mana.dcl.eth', 'name.eth', 'my-world.eth', 'your.world.eth']) expect(isWorldName(name)).toBe(true)
    for (const name of ['my-world', '../x', 'a?b', 'a_b.eth', 'a..eth', 'http://localhost:8000', '']) expect(isWorldName(name)).toBe(false)
  })

  it('reads the world a realm is from its name or its address', () => {
    expect(worldOfRealm('Mana.dcl.eth')).toBe('mana.dcl.eth')
    expect(worldOfRealm('https://worlds.example/world/mana.dcl.eth')).toBe('mana.dcl.eth')
    expect(worldOfRealm('https://worlds.example/world/name.eth/')).toBe('name.eth')
    expect(worldOfRealm('https://worlds.example/world/Your.world.eth')).toBe('your.world.eth')
    expect(worldOfRealm('https://worlds.example/world/arcade.my-guild.eth')).toBe('arcade.my-guild.eth')
    expect(worldOfRealm('arcade.my-guild.eth')).toBe('arcade.my-guild.eth')
    // the path alone: a query or a fragment names no world, and hides none
    for (const tail of ['?x=/world/other.dcl.eth', '#/world/other.dcl.eth', '/?x=/world/other.dcl.eth#/world/other.dcl.eth']) {
      expect(worldOfRealm(`https://worlds.example/world/mana.dcl.eth${tail}`)).toBe('mana.dcl.eth')
      expect(worldOfRealm(`https://worlds.example/world/mana.dcl.eth/about${tail}`)).toBeNull()
      expect(worldOfRealm(`https://realm.example${tail}`)).toBeNull()
    }
    // Genesis City's realm, a preview's, and a short name any realm may have
    for (const realm of ['main', 'https://realm.example/main', 'http://localhost:8000', 'LocalPreview', '']) expect(worldOfRealm(realm)).toBeNull()
  })

  it("reads the world of a realm report from the realm's address before its name", () => {
    expect(worldOfRealmReport('https://worlds.example/worlds-content-server/world/arca.dcl.eth', 'arca')).toBe('arca.dcl.eth')
    expect(worldOfRealmReport('https://worlds.example/world', 'arca.dcl.eth')).toBe('arca.dcl.eth')
    expect(worldOfRealmReport('https://worlds.example/world/arca.dcl.eth', 'keep.dcl.eth')).toBe('arca.dcl.eth')
    expect(worldOfRealmReport('', 'Arca.dcl.eth')).toBe('arca.dcl.eth')
    expect(worldOfRealmReport('https://realm.example', 'main')).toBeNull()
    expect(worldOfRealmReport('http://localhost:8000', 'LocalPreview')).toBeNull()
    expect(worldOfRealmReport('', 'arca')).toBeNull()
  })

  it('picks random parcels inside the square city', () => {
    expect(randomParcel(() => 0)).toEqual({ x: -150, y: -150 })
    expect(randomParcel(() => 0.9999)).toEqual({ x: 149, y: 149 })
  })
})
