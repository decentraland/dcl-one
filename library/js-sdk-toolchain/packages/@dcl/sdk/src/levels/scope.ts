import type { Entity, IEngine, SystemFn } from '@dcl/ecs'

/** What the scripts of one copy of a level have made. All of it goes when the copy does. */
export type Scope = {
  entities: Set<Entity>
  /** Runs code of the copy. What it makes before it returns belongs to the copy. */
  run<T>(code: () => T): T
  /**
   * Removes the systems, timers and event handlers, and lets no callback of the copy run again. The
   * handlers of an entity that goes away as well can stay.
   */
  end(goesToo?: (entity: Entity) => boolean): void
}

type AnyFunction = (...args: any[]) => any
type Timers = { [name: string]: any }

export type ScopeSources = {
  engine: IEngine
  /** Objects whose `setTimeout` and `setInterval` scenes use. */
  timers: Timers[]
  /** Objects whose functions take callbacks, such as `pointerEventsSystem`. */
  listeners: object[]
}

/** The function that removes what the one of this name adds: `removeOnClick` for `onClick`, and so on. */
const getRemoverName = (name: string) =>
  name.startsWith('on')
    ? `removeO${name.slice(1)}`
    : name.endsWith('Raycast')
      ? 'removeRaycasterEntity'
      : name.replace(/^(register|add)/, 'remove')

/** The entity that a handler is for, which is the first argument or in it. */
function getEntity(first: unknown): Entity | undefined {
  const entity = typeof first === 'object' && first ? (first as { entity?: unknown }).entity : first
  return typeof entity === 'number' ? (entity as Entity) : undefined
}

/**
 * Watches the ways a script has to make something that outlives the call it is made in. Only code
 * that runs in a scope is affected.
 */
export function createScopes({ engine, timers, listeners }: ScopeSources) {
  let current: OwnScope | undefined

  type OwnScope = Scope & {
    isOver: boolean
    systems: Map<SystemFn, SystemFn>
    stopTimers: Map<unknown, () => void>
    handlers: Set<Handler>
  }
  type Handler = {
    scope: OwnScope
    /** For what an entity has one of at a time, such as what to do when it is clicked. */
    entity?: Entity
    remove(): void
    forget?(): void
  }

  function runIn<T>(scope: OwnScope | undefined, code: () => T): T {
    const before = current
    current = scope
    try {
      return code()
    } finally {
      current = before
    }
  }

  /** The callback as one of the scope's, which does nothing once the scope is over. */
  function bind(scope: OwnScope, callback: AnyFunction): AnyFunction {
    return (...args) => (scope.isOver ? undefined : runIn(scope, () => callback(...args)))
  }

  const { addEntity, addSystem, removeSystem } = engine
  const wrapped = new Map<SystemFn, Set<OwnScope>>()

  engine.addEntity = () => {
    const entity = addEntity()
    current?.entities.add(entity)
    return entity
  }

  engine.addSystem = (system, priority, name) => {
    const scope = current
    if (!scope) return addSystem(system, priority, name)
    if (scope.systems.has(system)) throw new Error(`System ${JSON.stringify(name ?? system.name)} already added`)
    const own = bind(scope, system) as SystemFn
    addSystem(own, priority, name ?? system.name)
    scope.systems.set(system, own)
    wrapped.set(system, (wrapped.get(system) ?? new Set()).add(scope))
  }

  function forgetSystem(scope: OwnScope, system: SystemFn): boolean {
    const own = scope.systems.get(system)!
    const scopes = wrapped.get(system)!
    scope.systems.delete(system)
    scopes.delete(scope)
    if (scopes.size === 0) wrapped.delete(system)
    return removeSystem(own)
  }

  engine.removeSystem = (selector) => {
    if (typeof selector === 'string') return removeSystem(selector)
    // Two copies can have added the same function: each one removes its own.
    const scopes = wrapped.get(selector)
    const scope = current && scopes?.has(current) ? current : scopes?.values().next().value
    return scope ? forgetSystem(scope, selector) : removeSystem(selector)
  }

  for (const target of timers) {
    const owners = new Map<unknown, OwnScope>()
    for (const [start, stop] of [
      ['setTimeout', 'clearTimeout'],
      ['setInterval', 'clearInterval']
    ]) {
      const startTimer = target[start]
      const stopTimer = target[stop]
      if (typeof startTimer !== 'function' || typeof stopTimer !== 'function') continue
      const forget = (timer: unknown) => {
        owners.get(timer)?.stopTimers.delete(timer)
        owners.delete(timer)
      }
      target[start] = (callback: AnyFunction, ...rest: unknown[]) => {
        const scope = current
        if (!scope) return startTimer.call(target, callback, ...rest)
        const call = bind(scope, callback)
        const timer = startTimer.call(
          target,
          (...args: unknown[]) => {
            if (start === 'setTimeout') forget(timer)
            call(...args)
          },
          ...rest
        )
        owners.set(timer, scope)
        scope.stopTimers.set(timer, () => {
          owners.delete(timer)
          stopTimer.call(target, timer)
        })
        return timer
      }
      target[stop] = (timer: unknown) => {
        forget(timer)
        stopTimer.call(target, timer)
      }
    }
  }

  for (const target of listeners as Record<string, unknown>[]) {
    /** The handlers that scopes have added, by how they are removed and their entity. */
    const handlers = new Map<string, Handler>()
    const forget = (key: string) => {
      const handler = handlers.get(key)
      handler?.scope.handlers.delete(handler)
      handlers.delete(key)
    }

    const functions = { ...target }
    for (const [name, listen] of Object.entries(functions)) {
      if (typeof listen !== 'function') continue
      const removerName = getRemoverName(name)
      // (some, such as `setUiRenderer`, have none)
      const remove = removerName === name ? undefined : functions[removerName]
      target[name] = (...args: unknown[]) => {
        const scope = current
        const entity = getEntity(args[0])
        // Whoever adds or removes one takes the place of the one before.
        const key = `${typeof remove === 'function' ? removerName : name}:${entity}`
        forget(key)
        if (!scope || !args.some((arg) => typeof arg === 'function')) return listen(...args)
        const own = args.map((arg) => (typeof arg === 'function' ? bind(scope, arg as AnyFunction) : arg))
        if (typeof remove === 'function') {
          if (entity === undefined) {
            // One of any number, such as those for players who enter
            scope.handlers.add({ scope, remove: () => remove(...own) })
          } else {
            const handler: Handler = { entity, scope, remove: () => remove(entity), forget: () => forget(key) }
            handlers.set(key, handler)
            scope.handlers.add(handler)
          }
        }
        return listen(...own)
      }
    }
  }

  function watchChanges<T extends { onChange: AnyFunction; __removeOnChange?: AnyFunction }>(component: T): T {
    const { onChange } = component
    component.onChange = (entity: Entity, callback: AnyFunction) => {
      const scope = current
      if (!scope) return onChange(entity, callback)
      const own = bind(scope, callback)
      // (without an entity, as the component keeps those of entities that are gone)
      scope.handlers.add({ scope, remove: () => component.__removeOnChange?.(entity, own) })
      return onChange(entity, own)
    }
    return component
  }
  for (const component of engine.componentsIter()) watchChanges(component)
  const defining = engine as unknown as Record<string, AnyFunction>
  for (const name of ['defineComponent', 'defineComponentFromSchema', 'defineValueSetComponentFromSchema']) {
    const define = defining[name]
    const known = new WeakSet<object>(engine.componentsIter())
    defining[name] = (...args) => {
      const component = define(...args)
      if (!known.has(component)) known.add(watchChanges(component))
      return component
    }
  }

  /** Runs code that belongs to nobody, whoever calls it. */
  const outside = <T>(code: () => T): T => runIn(undefined, code)

  function createScope(): Scope {
    const scope: OwnScope = {
      isOver: false,
      entities: new Set(),
      systems: new Map(),
      stopTimers: new Map(),
      handlers: new Set(),
      run: (code) => runIn(scope, code),
      end(goesToo) {
        scope.isOver = true
        for (const { entity, remove, forget } of [...scope.handlers]) {
          forget?.()
          if (entity === undefined || !(goesToo?.(entity) || scope.entities.has(entity))) remove()
        }
        scope.handlers.clear()
        for (const system of [...scope.systems.keys()]) forgetSystem(scope, system)
        for (const stop of scope.stopTimers.values()) stop()
        scope.stopTimers.clear()
      }
    }
    return scope
  }

  return { createScope, outside, getCurrent: (): Scope | undefined => current }
}

export type Scopes = ReturnType<typeof createScopes>
