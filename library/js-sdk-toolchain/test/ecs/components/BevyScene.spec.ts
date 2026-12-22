import { Engine, components } from '../../../packages/@dcl/ecs/src'

describe('Bevy scene components', () => {
  it('registers movement, lighting and UI components alongside the scene sky', () => {
    const engine = Engine()
    expect(components.GltfNode(engine).componentId).toBe(1200)
    expect(components.GltfNodeState(engine).componentId).toBe(1201)
    expect(components.UiScrollResult(engine).componentId).toBe(1202)
    expect(components.UiCanvas(engine).componentId).toBe(1203)
    expect(components.GlobalLight(engine).componentId).toBe(1206)
    expect(components.AvatarMovementInfo(engine).componentId).toBe(1500)
    expect(components.AvatarMovement(engine).componentId).toBe(1501)
    components.Skybox(engine).create(engine.RootEntity, {})
    components.EnvironmentFog(engine).create(engine.RootEntity, { density: 0.03 })
    components.Sun(engine).create(engine.RootEntity, {})
  })
})
