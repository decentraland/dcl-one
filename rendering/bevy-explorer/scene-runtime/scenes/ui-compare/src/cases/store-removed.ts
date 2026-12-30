// What a component keeps of an entity that was removed, once the removal is sent: nothing. A
// dump has no deletes of it, and a value it is given again has the first timestamp there is.
// An SDK that keeps its timestamps has the deletes in the dump and goes on from them.
//
// 512 to 514 are a to c. a is removed and given a value again, b is removed, c stays.
import { Billboard, engine } from '@dcl/sdk/ecs'
import { clock } from '../clock'
import { Any, Own, dumped, entities, say } from '../stores'

export function storeRemoved() {
  const [a, b, c] = entities(3)
  const kinds: [string, Any, (n: number) => unknown][] = [
    ['own', Own, (n) => ({ n })],
    ['billboard', Billboard, (n) => ({ billboardMode: n })]
  ]
  engine.addSystem(() => {
    for (const [kind, component, value] of kinds) {
      if (clock.t === 1) for (const entity of [a, b, c]) component.create(entity, value(1))
      if (clock.t === 2) for (const entity of [a, b, c]) component.createOrReplace(entity, value(2))
      // an entity that is removed can still be given a value, by its number
      if (clock.t === 6) component.createOrReplace(a, value(3))
      if (clock.t === 5 || clock.t === 8) say(`${kind} dumped: ${dumped(component)}`)
    }
    if (clock.t === 3) for (const entity of [a, b]) engine.removeEntity(entity)
  })
}
