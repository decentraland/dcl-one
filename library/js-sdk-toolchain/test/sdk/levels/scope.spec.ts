import { Engine, Schemas } from '../../../packages/@dcl/ecs/src'
import type { Scope, Scopes } from '../../../packages/@dcl/sdk/src/levels/scope'
import { createScopes } from '../../../packages/@dcl/sdk/src/levels/scope'

describe('when code runs in a scope', () => {
  let engine: ReturnType<typeof Engine>
  let pending: Map<number, () => void>
  let timers: Record<string, (...args: any[]) => any>
  let clicks: (() => void)[]
  let removed: number[]
  let entered: (() => void)[]
  let ui: (() => void) | undefined
  let listeners: {
    onClick(entity: number | { entity: number }, callback: () => void): void
    removeOnClick(entity: number): void
    onEnter(callback: () => void): void
    removeOnEnter(callback: () => void): void
    setUi(callback: () => void): void
  }
  let scopes: Scopes
  let scope: Scope
  let calls: string[]

  beforeEach(() => {
    engine = Engine()
    pending = new Map()
    let last = 0
    const start = (callback: () => void) => {
      pending.set(++last, callback)
      return last
    }
    const stop = (timer: number) => pending.delete(timer)
    timers = { setTimeout: start, clearTimeout: stop, setInterval: start, clearInterval: stop }
    clicks = []
    removed = []
    entered = []
    listeners = {
      onClick: (_entity, callback) => void clicks.push(callback),
      removeOnClick: (entity) => void removed.push(entity),
      onEnter: (callback) => void entered.push(callback),
      removeOnEnter: (callback) => void entered.splice(entered.indexOf(callback), 1),
      setUi: (callback) => void (ui = callback)
    }
    scopes = createScopes({ engine: engine as any, timers: [timers], listeners: [listeners] })
    scope = scopes.createScope()
    calls = []
  })

  it('should have the entities it makes, and not those that others make', () => {
    const entity = scope.run(() => engine.addEntity())
    engine.addEntity()
    expect([...scope.entities]).toEqual([entity])
  })

  it('should have what its systems make, until it ends', async () => {
    scope.run(() => engine.addSystem(() => void engine.addEntity()))
    await engine.update(1)
    expect(scope.entities.size).toBe(1)
    scope.end()
    await engine.update(1)
    expect(scope.entities.size).toBe(1)
  })

  it('should end only its own system when two scopes add the same function', async () => {
    const other = scopes.createScope()
    const system = () => void calls.push(scopes.getCurrent() === scope ? 'one' : 'other')
    scope.run(() => engine.addSystem(system))
    other.run(() => engine.addSystem(system))
    await engine.update(1)
    expect(calls.sort()).toEqual(['one', 'other'])
    calls = []
    scope.end()
    await engine.update(1)
    expect(calls).toEqual(['other'])
    other.run(() => engine.removeSystem(system))
    await engine.update(1)
    expect(calls).toEqual(['other'])
  })

  it('should stop its timers, and leave those of others', () => {
    scope.run(() => {
      timers.setTimeout(() => calls.push('timeout'))
      timers.setInterval(() => calls.push('interval'))
    })
    timers.setTimeout(() => calls.push('not of the scope'))
    scope.end()
    for (const callback of pending.values()) callback()
    expect(calls).toEqual(['not of the scope'])
  })

  it('should have the timers that its timers start', () => {
    scope.run(() => timers.setTimeout(() => timers.setTimeout(() => calls.push('second'))))
    const [[first, callback]] = pending
    pending.delete(first)
    callback()
    expect(pending.size).toBe(1)
    scope.end()
    expect(pending.size).toBe(0)
  })

  it('should let no callback run once it is over', () => {
    scope.run(() => listeners.onClick(1, () => calls.push('of the scope')))
    listeners.onClick(1, () => calls.push('not of the scope'))
    for (const click of clicks) click()
    scope.end()
    for (const click of clicks) click()
    expect(calls).toEqual(['of the scope', 'not of the scope', 'not of the scope'])
  })

  it('should take its handlers off what stays', () => {
    const [stays, goes, own] = [600, 601, scope.run(() => engine.addEntity())]
    scope.run(() => {
      for (const entity of [stays, { entity: goes }, own]) listeners.onClick(entity, () => {})
      listeners.onEnter(() => calls.push('enter'))
    })
    scope.end((entity) => entity === goes)
    expect(removed).toEqual([stays])
    expect(entered).toEqual([])
    for (const click of clicks) click()
    expect(calls).toEqual([])
  })

  it('should reach who asks for the players by importing the functions', () => {
    const { default: players, onEnterScene, onLeaveScene } = jest.requireActual('../../../packages/@dcl/sdk/players')
    const heard: string[] = []
    players.onEnterScene = () => heard.push('enter')
    players.onLeaveScene = () => heard.push('leave')
    onEnterScene(() => {})
    onLeaveScene(() => {})
    expect(heard).toEqual(['enter', 'leave'])
  })

  it('should leave alone what has no way to be removed, once something else took its place', () => {
    scope.run(() => listeners.setUi(() => calls.push('of the scope')))
    listeners.setUi(() => calls.push('of the scene'))
    scope.end()
    ui!()
    expect(calls).toEqual(['of the scene'])
  })

  it('should leave a handler that took the place of its own, or that it removed itself', () => {
    scope.run(() => {
      for (const entity of [600, 601, 602]) listeners.onClick(entity, () => {})
      listeners.removeOnClick(602)
    })
    listeners.onClick(600, () => {})
    scopes.createScope().run(() => listeners.onClick(601, () => {}))
    removed = []
    scope.end()
    expect(removed).toEqual([])
  })

  it('should hear no more of the changes of a component once it is over', async () => {
    const Early = engine.getComponent(1) as any
    const Late = engine.defineComponent('test::Late', {})
    const entity = engine.addEntity()
    for (const [name, component] of Object.entries({ Early, Late })) {
      scope.run(() => component.onChange(entity, () => calls.push(name)))
      component.onChange(entity, () => calls.push(`${name} of the scene`))
    }
    const change = async () => {
      calls = []
      Early.createOrReplace(entity)
      Late.createOrReplace(entity)
      await engine.update(1)
      return calls.sort()
    }
    expect(await change()).toEqual(['Early', 'Early of the scene', 'Late', 'Late of the scene'])
    scope.end()
    expect(await change()).toEqual(['Early of the scene', 'Late of the scene'])
  })

  it('should leave nothing behind, however often a level is loaded', async () => {
    const Early = engine.getComponent(1) as any
    const Late = engine.defineValueSetComponentFromSchema('test::Late', Schemas.Map({ at: Schemas.Int }), {
      timestampFunction: ({ at }) => at,
      maxElements: 5
    }) as any
    const stays = engine.addEntity()
    // What each component is told to call, and not told to forget
    const waiting: unknown[] = []
    for (const component of [Early, Late]) {
      const { onChange, __removeOnChange: remove } = component
      component.onChange = (entity: number, callback: unknown) => {
        waiting.push(callback)
        onChange(entity, callback)
      }
      component.__removeOnChange = (entity: number, callback: unknown) => {
        waiting.splice(waiting.indexOf(callback), 1)
        remove(entity, callback)
      }
    }
    scopes = createScopes({ engine: engine as any, timers: [timers], listeners: [listeners] })
    const ofScene = [Early, Late].map((component) => {
      const heard = jest.fn()
      component.onChange(stays, heard)
      return heard
    })
    listeners.onEnter(() => calls.push('enter of the scene'))
    for (let i = 0; i < 20; i++) {
      const level = scopes.createScope()
      level.run(() => {
        for (const entity of [stays, engine.addEntity()]) {
          Early.onChange(entity, () => calls.push('Early'))
          Late.onChange(entity, () => calls.push('Late'))
        }
        listeners.onEnter(() => calls.push('enter'))
        listeners.onEnter(() => calls.push('enter again'))
      })
      Early.createOrReplace(stays)
      Late.addValue(stays, { at: i })
      await engine.update(1)
      for (const enter of entered) enter()
      expect(calls.splice(0).sort()).toEqual(['Early', 'Late', 'enter', 'enter again', 'enter of the scene'])
      level.end()
    }
    expect(waiting).toEqual(ofScene)
    expect(entered).toHaveLength(1)
    for (const heard of ofScene) expect(heard).toHaveBeenCalledTimes(20)
  })

  it('should not have what is made outside of it', () => {
    scope.run(() => scopes.outside(() => engine.addEntity()))
    expect(scope.entities.size).toBe(0)
  })

  it('should not go on when its code throws', () => {
    expect(() =>
      scope.run(() => {
        throw new Error('of a script')
      })
    ).toThrow('of a script')
    expect(scopes.getCurrent()).toBeUndefined()
  })
})
