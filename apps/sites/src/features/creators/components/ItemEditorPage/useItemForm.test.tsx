// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { useMemo } from 'react'
import { act, renderHook } from '@testing-library/react'
import { BodyShape, type SpringBoneParams } from '@dcl/schemas'
import { describe, expect, it, vi } from 'vitest'
import { ItemType, type Item } from '@/data/lib/creators/items'
import { useItemForm } from './useItemForm'

// The models are not read here: what an item stores is what its form starts from.
vi.mock('../../hooks/useSpringBones', () => ({
  useSpringBones: (item: Item | null) =>
    useMemo(
      () => ({
        models: [],
        bonesByHash: {},
        initialParams: { ...item?.data.springBones?.models }
      }),
      [item]
    )
}))

const chain = (stiffness: number): SpringBoneParams => ({
  stiffness,
  gravityPower: 0,
  gravityDir: [0, -1, 0],
  drag: 0.5,
  center: undefined,
  isRoot: true
})

const springBones = (male: number, female: number) => ({
  version: 1,
  models: {
    bafymale: { tail: chain(male) },
    bafyfemale: { tail: chain(female) }
  }
})

const hat: Item = {
  id: 'w1',
  name: 'Hat',
  description: 'A hat',
  thumbnail: 'thumbnail.png',
  owner: '0xabc',
  rarity: 'epic',
  isPublished: false,
  isApproved: false,
  inCatalyst: false,
  type: ItemType.WEARABLE,
  data: {
    category: 'hat',
    hides: ['hair'],
    replaces: [],
    tags: ['cool'],
    springBones: springBones(1, 1),
    representations: [
      {
        bodyShapes: [BodyShape.MALE],
        mainFile: 'male/hat.glb',
        contents: ['male/hat.glb'],
        overrideHides: [],
        overrideReplaces: []
      }
    ]
  },
  contents: { 'male/hat.glb': 'bafymale' },
  createdAt: 1,
  updatedAt: 1
}

const renderForm = (item: Item = hat) =>
  renderHook(({ item }: { item: Item | null }) => useItemForm(item), { initialProps: { item } })

describe('useItemForm', () => {
  it('takes what a new read of the item changed and keeps the edits', () => {
    const { result, rerender } = renderForm()
    act(() =>
      result.current.dispatch({
        type: 'setText',
        field: 'name',
        value: 'Top hat'
      })
    )

    const read = {
      ...hat,
      name: 'Cap',
      description: 'A cap',
      data: { ...hat.data, tags: ['new'] }
    }
    rerender({ item: read })

    expect(result.current.draft).toMatchObject({
      name: 'Top hat',
      description: 'A cap',
      tags: ['new']
    })
    expect(result.current.isDraftDirty).toBe(true)
  })

  it('stays without changes when a new read arrives and nothing was edited', () => {
    const { result, rerender } = renderForm()

    rerender({
      item: {
        ...hat,
        name: 'Cap',
        data: { ...hat.data, springBones: springBones(3, 1) }
      }
    })

    expect(result.current.draft.name).toBe('Cap')
    expect(result.current.springBoneParams.bafymale.tail.stiffness).toBe(3)
    expect(result.current.isDirty).toBe(false)
  })

  it('keeps the edited spring bones of a model when the item is read again', () => {
    const { result, rerender } = renderForm()
    act(() =>
      result.current.setSpringBoneParams(params => ({
        ...params,
        bafymale: { tail: chain(9) }
      }))
    )

    rerender({
      item: { ...hat, data: { ...hat.data, springBones: springBones(1, 4) } }
    })

    expect(result.current.springBoneParams.bafymale.tail.stiffness).toBe(9)
    expect(result.current.springBoneParams.bafyfemale.tail.stiffness).toBe(4)
    expect(result.current.isSpringBonesDirty).toBe(true)
  })

  it('starts again from another item, even one with the same models', () => {
    const { result, rerender } = renderForm()
    act(() => {
      result.current.dispatch({
        type: 'setText',
        field: 'name',
        value: 'Top hat'
      })
      result.current.setSpringBoneParams(params => ({
        ...params,
        bafymale: { tail: chain(9) }
      }))
    })

    rerender({ item: { ...hat, id: 'w2', name: 'Scarf' } })

    expect(result.current.draft.name).toBe('Scarf')
    expect(result.current.springBoneParams.bafymale.tail.stiffness).toBe(1)
    expect(result.current.isDirty).toBe(false)
  })

  it('has no changes left after a save, before and after the saved item is read', () => {
    const skin = { ...hat, data: { ...hat.data, category: 'skin', hides: [] } }
    const { result, rerender } = renderForm(skin)
    act(() => {
      result.current.dispatch({ type: 'setText', field: 'name', value: 'Top hat ' })
      result.current.dispatch({ type: 'setHides', hides: ['mask'] })
      result.current.setSpringBoneParams(params => ({ ...params, bafymale: { tail: chain(9) } }))
    })
    const saved = {
      ...skin,
      name: 'Top hat',
      data: { ...skin.data, hides: ['mask'], springBones: springBones(9, 1) }
    }

    act(() => result.current.reset(saved))
    rerender({ item: saved })

    expect(result.current.draft).toMatchObject({ name: 'Top hat', hides: ['mask'] })
    expect(result.current.springBoneParams.bafymale.tail.stiffness).toBe(9)
    expect(result.current.isDirty).toBe(false)
  })

  it.each([
    ['as someone else changed it', 5],
    ['as this save already stored it', 9]
  ])('has no changes left after a save during which the item was read again, %s', (_, stiffness) => {
    const withBones = (male: number): Item => ({ ...hat, data: { ...hat.data, springBones: springBones(male, 1) } })
    const { result, rerender } = renderForm()
    act(() => result.current.setSpringBoneParams(params => ({ ...params, bafymale: { tail: chain(9) } })))
    const { reset } = result.current
    rerender({ item: withBones(stiffness) })

    const saved = withBones(9)
    act(() => reset(saved))
    rerender({ item: saved })

    expect(result.current.springBoneParams.bafymale.tail.stiffness).toBe(9)
    expect(result.current.isDirty).toBe(false)
  })
})
