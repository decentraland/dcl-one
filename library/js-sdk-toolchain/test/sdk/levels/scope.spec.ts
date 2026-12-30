import { Engine } from '../../../packages/@dcl/ecs/src'
import type { Scope, Scopes } from '../../../packages/@dcl/sdk/src/levels/scope'
import { createScopes } from '../../../packages/@dcl/sdk/src/levels/scope'

describe('when code runs in a scope', () => {
  let engine: ReturnType<typeof Engine>
  let pending: Map<number, () => void>
  let timers: Record<string, (...args: any[]) => any>
  let clicks: (() => void)[]
  let listeners: { onClick(entity: number, callback: () => void): void }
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
    listeners = { onClick: (_entity, callback) => void clicks.push(callback) }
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
