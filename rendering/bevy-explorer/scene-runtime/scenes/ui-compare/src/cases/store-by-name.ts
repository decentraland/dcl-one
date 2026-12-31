// `engine.getEntityOrNullByName`, which the native core answers itself where it keeps the
// Name component's values: names two entities have, the empty name, what is no name at all;
// a name changed where it is, replaced, removed and put back (which moves the entity to the
// end); and look-ups made in a loop that changes names as it goes.
// One getter removes the current name and changes a later one during a search.
// The last search reads `Object.freeze` through a getter.
//
// 512 a  one
// 513 b  two
// 514 c  two
// 515 d  (the empty name)
// 516 e
import { Entity, Name, engine } from '@dcl/sdk/ecs'
import { clock } from '../clock'
import { attempt, entities, say } from '../stores'

export function storeByName() {
  const [a, b, c, d, e] = entities(5)
  const find = engine.getEntityOrNullByName as (value: unknown) => Entity | null
  const found = (...values: unknown[]) => values.map((value) => attempt(() => String(find(value)))).join(' ')

  engine.addSystem(() => {
    switch (clock.t) {
      case 1:
        Name.create(a, { value: 'one' })
        Name.create(b, { value: 'two' })
        Name.create(c, { value: 'two' })
        Name.create(d, { value: '' })
        break

      case 2:
        say(`one, two, the empty name, none: ${found('one', 'two', '', 'none')}`)
        say(`no name: ${found(undefined, null, 5, NaN, {}, ['one'])}`)
        say(`by name: ${engine.getEntityByName<string>('two')} ${engine.getEntityByName<string>('none')}`)
        break

      // changed where it is, and replaced
      case 3:
        Name.getMutable(b).value = 'three'
        say(`two renamed three: ${found('two', 'three')}`)
        Name.createOrReplace(a, { value: 'two' })
        say(`one replaced with two: ${found('one', 'two')}`)
        break

      // removed and put back, which is last from then on
      case 4:
        Name.deleteFrom(a)
        say(`the first removed: ${found('two')}`)
        Name.create(a, { value: 'two' })
        say(`and put back: ${found('two')}`)
        Name.deleteFrom(c)
        say(`the other removed: ${found('two')}`)
        Name.create(c, { value: 'two' })
        break

      // looked for in a loop that changes names as it goes
      case 5: {
        const seen: string[] = []
        for (const [entity, name] of engine.getEntitiesWith(Name)) {
          seen.push(`${entity}:${name.value}:${find('two')}:${find('late')}`)
          if (entity === b) {
            Name.deleteFrom(a)
            Name.create(e, { value: 'late' })
            Name.getMutable(d).value = 'two'
          }
        }
        say(`on the way: ${seen.join(' ')}`)
        say(`afterwards: ${found('two', 'late', 'three', '')}`)
        break
      }

      // The first name can remove itself and change a later one during the search.
      case 6: {
        Object.defineProperty(Name.getMutable(b), 'value', {
          enumerable: true,
          configurable: true,
          get() {
            Name.deleteFrom(b)
            Name.getMutable(e).value = 'changed'
            return 'removed'
          }
        })
        say(`getter: ${find('changed')} ${Name.has(b)}`)
        break
      }

      // Replacing a previously read built-in with a getter must affect the next copy.
      case 7: {
        const descriptor = Object.getOwnPropertyDescriptor(Object, 'freeze')!
        let called = false
        Object.defineProperty(Object, 'freeze', {
          configurable: true,
          get() {
            called = true
            return descriptor.value
          }
        })
        try {
          const match = find('changed')
          say(`freeze getter: ${match} ${called}`)
        } finally {
          Object.defineProperty(Object, 'freeze', descriptor)
        }
        break
      }
    }
  })
}
