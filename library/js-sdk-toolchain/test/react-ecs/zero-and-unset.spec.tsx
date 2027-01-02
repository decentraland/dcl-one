import type { Entity } from '../../packages/@dcl/ecs'
import { components } from '../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import type { EntityPropTypes, UiLabelProps } from '../../packages/@dcl/react-ecs/src'
import { Input, Label, ReactEcs, UiEntity } from '../../packages/@dcl/react-ecs/src'
import { setupEngine, WHOLE_SCREEN } from './utils'

/**
 * An update has to leave an element as mounting it with the same props would. `0` is a value
 * for these props and unset is another, so going from one to the other has to be sent.
 */
describe('UI props that go between 0 and unset', () => {
  // What the renderer reads once `steps` were rendered in turn, one a tick, on one element
  async function rendered(
    componentName: 'UiTransform' | 'UiText' | 'UiBackground' | 'UiInput',
    steps: (() => ReactEcs.JSX.Element)[]
  ) {
    const { engine, uiRenderer } = setupEngine()
    const component = components[componentName](engine)
    const entity = ((engine.addEntity() as number) + 1) as Entity
    let ui = steps[0]
    uiRenderer.setUiRenderer(() => ui(), WHOLE_SCREEN)
    for (const step of steps) {
      ui = step
      await engine.update(1)
    }
    const bytes = new ReadWriteByteBuffer()
    component.schema.serialize(component.get(entity) as any, bytes)
    return component.schema.deserialize(new ReadWriteByteBuffer(bytes.toBinary())) as Record<string, any>
  }

  const box = (uiTransform: EntityPropTypes['uiTransform']) => () => <UiEntity uiTransform={uiTransform} />
  const label = (props: Partial<UiLabelProps>) => () => <Label value="text" {...props} />
  const image = (wrapMode?: 'repeat') => () => <UiEntity uiBackground={{ texture: { src: 'a.png', wrapMode } }} />
  const input = (placeholder?: string) => () => <Input placeholder={placeholder} />

  it.each([
    ['opacity', box({ opacity: 0 }), box({ opacity: undefined })],
    ['flexShrink', box({ flexShrink: 0 }), box({})],
    ['zIndex', box({ zIndex: 0 }), box({ zIndex: undefined })],
    ['flexGrow', box({ flexGrow: 0 }), box({ flexGrow: undefined })],
    ['flexBasis', box({ flexBasis: 0 }), box({ flexBasis: undefined })]
  ])('%s', async (name, zero, unset) => {
    const mountedZero = await rendered('UiTransform', [zero])
    const mountedUnset = await rendered('UiTransform', [unset])
    expect(mountedZero[name]).toBe(0)
    expect(await rendered('UiTransform', [zero, unset])).toEqual(mountedUnset)
    expect(await rendered('UiTransform', [unset, zero])).toEqual(mountedZero)
  })

  it.each([
    ['textAlign', label({ textAlign: 'top-left' })],
    ['font', label({ font: 'sans-serif' })]
  ])('%s', async (name, zero) => {
    expect((await rendered('UiText', [zero]))[name]).toBe(0)
    expect((await rendered('UiText', [zero, label({})]))[name]).toBeUndefined()
    expect((await rendered('UiText', [label({}), zero]))[name]).toBe(0)
  })

  it('inside a texture', async () => {
    const wrapMode = async (...steps: (() => ReactEcs.JSX.Element)[]) =>
      (await rendered('UiBackground', steps)).texture.tex.texture.wrapMode
    expect(await wrapMode(image('repeat'))).toBe(0)
    expect(await wrapMode(image('repeat'), image())).toBeUndefined()
    expect(await wrapMode(image(), image('repeat'))).toBe(0)
  })

  it('writes the default of a field that cannot be left out', async () => {
    const unsetFlex = box({ flexGrow: undefined, flexBasis: undefined })
    const afterOne = await rendered('UiTransform', [box({ flexGrow: 1, flexBasis: 1 }), unsetFlex])
    expect(afterOne).toMatchObject({ flexGrow: 0, flexBasis: 0 })
    expect((await rendered('UiInput', [input('name'), input(''), input()])).placeholder).toBe('')
  })
})
