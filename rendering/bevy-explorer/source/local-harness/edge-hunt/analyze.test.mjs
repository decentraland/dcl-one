import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chance, Hunt } from './analyze.mjs'

const BINDINGS = { IaForward: ['KeyW'], IaRight: ['KeyD'], IaJump: ['Space'], IaWalk: ['ControlLeft'], IaBackward: ['KeyS', 'ArrowDown'] }

// Plays the engine of this build: within one frame a scene gets every Down before every Up.
function player(load = {}) {
  const events = []
  const hunt = new Hunt({ notify: (kind, item) => events.push([kind, item]), load: () => load })
  hunt.bind(BINDINGS)
  let f = 0, t = 0
  const down = new Set()
  return { hunt, events, frame(dt, keys = [], { v, blocked = [], n = 2, x = 0 } = {}) {
    t += dt
    const e = [], ups = new Set(), downs = new Set()
    keys.forEach(([input, state, at]) => {
      hunt.key(input, !!state, at ?? t - dt / 2)
      e.push([input, state])
      state ? down.add(input) : down.delete(input)
      if (blocked.includes(input)) return
      const action = Object.keys(BINDINGS).find(name => BINDINGS[name].includes(input))
      ;(state ? downs : ups).add(action)
    })
    const s = [...[...downs].map(a => [a, 1, 0]), ...[...ups].map(a => [a, 0, 0])]
    hunt.frame({ f: ++f, t, dt, x, e, s, n, h: [...down], b: blocked, v: v ?? [8, 8], g: 1 })
  } }
}

test('a release and a press in one frame is caught, and the avatar stands until the key is released', () => {
  const { hunt, events, frame } = player()
  frame(16, [['KeyW', 1]])
  for (let i = 0; i < 5; i++) frame(16)
  frame(112, [['KeyW', 0, 200], ['KeyW', 1, 238]])
  frame(16)
  for (let i = 0; i < 25; i++) frame(16, [], { v: [0, 0] })
  frame(16, [['KeyW', 0]], { v: [0, 0] })
  for (let i = 0; i < 3; i++) frame(16, [], { v: [0, 0] })
  const { total, catches } = hunt.export()
  assert.deepEqual([total.attempts, total.caught, total.stuck, total.stood, total.harmless], [1, 1, 1, 1, 0])
  const [row] = catches
  assert.equal(row.gapMs, 38)
  assert.equal(row.gapFrom, 'key events')
  assert.equal(row.frameMs, 112)
  assert.equal(row.physical, 'Up → Down')
  assert.equal(row.scene, 'IaForward: Down → Up')
  assert.equal(row.stuck[0].endedBy, 'клавишу отпустили')
  assert.equal(row.stuck[0].stoodMs, 400)
  assert.equal(row.harm, 'stood')
  assert.deepEqual(events.map(([kind]) => kind).filter((kind, i, all) => kind !== all[i - 1]), ['caught', 'stuck', 'released'])
  assert.equal(hunt.takeFresh().length, 1)
})

test('ordinary presses, two-frame pairs and repeats are not caught', () => {
  const { hunt, frame } = player()
  frame(16, [['KeyW', 1]])
  frame(16, [['KeyW', 0]])
  frame(16, [['KeyW', 1]])
  frame(16, [['KeyD', 1], ['KeyD', 0]])
  for (let i = 0; i < 70; i++) frame(16)
  frame(16, [['KeyW', 0]])
  const { total, pairs } = hunt.export()
  assert.deepEqual([total.attempts, total.caught, total.stuck, total.stuckOther], [1, 0, 0, 0])
  assert.equal(pairs[0].gapMs, 16)
  assert.equal(pairs[0].sameFrame, false)
})

test('a key that ends the frame released is caught without harm', () => {
  const { hunt, frame } = player()
  frame(16, [['Space', 1]])
  frame(200, [['Space', 0], ['Space', 1], ['Space', 0]])
  frame(16)
  const { total } = hunt.export()
  assert.deepEqual([total.caught, total.stuck, total.harmless], [1, 0, 1])
})

test('a short stuck state that never slowed the avatar does no harm', () => {
  const { hunt, frame } = player()
  frame(16, [['KeyW', 1]])
  frame(16)
  frame(50, [['KeyW', 0], ['KeyW', 1]])
  frame(16)
  frame(16, [['KeyW', 0]])
  frame(16)
  const { total } = hunt.export()
  assert.deepEqual([total.caught, total.stuck, total.stood, total.harmless], [1, 1, 0, 1])
})

test('a key the interface holds back is not a catch', () => {
  const { hunt, frame } = player()
  frame(16, [['KeyW', 1]], { blocked: ['KeyW'] })
  frame(100, [['KeyW', 0], ['KeyW', 1]], { blocked: ['KeyW'] })
  frame(16)
  const { total } = hunt.export()
  assert.deepEqual([total.caught, total.stuck, total.stuckOther], [0, 0, 0])
})

test('an artificial hitch and the load are marked, and modes are counted apart', () => {
  const load = { fps: null, hitch: 0, scene: 'empty' }
  const { hunt, frame } = player(load)
  frame(16, [['KeyW', 1]])
  frame(16, [['KeyW', 0]])
  frame(16, [['KeyW', 1]])
  load.hitch = 200
  frame(16, [], { x: 200 })
  frame(210, [['KeyW', 0], ['KeyW', 1]])
  const { byMode, pairs } = hunt.export()
  assert.deepEqual(pairs.map(pair => pair.artificialHitch), [false, true])
  assert.equal(byMode['fps=settings hitch=none scene=empty'].caught, 0)
  assert.equal(byMode['fps=settings hitch=200 scene=empty'].caught, 1)
})

test('a release while another input of the action is held is counted apart', () => {
  const { hunt, frame } = player()
  frame(16, [['KeyS', 1]])
  frame(16, [['ArrowDown', 1]])
  frame(16, [['KeyS', 0]])
  frame(16)
  const { total } = hunt.export()
  assert.deepEqual([total.caught, total.stuck, total.stuckOther], [0, 0, 1])
})

test('the chance follows the time spent in long frames', () => {
  assert.equal(chance(20, [16, 16]), 0)
  assert.equal(chance(50, [100]), 0.5)
  assert.ok(Math.abs(chance(100, [200, ...new Array(50).fill(16)]) - 0.1) < 0.001)
})

test('the log stays bounded', () => {
  const { hunt, frame } = player()
  frame(16, [['KeyW', 1]])
  for (let i = 0; i < 5200; i++) { frame(16, [['KeyW', 0]]); frame(16, [['KeyW', 1]]) }
  const { pairs, total, dropped } = hunt.export()
  assert.equal(pairs.length, 5000)
  assert.equal(dropped.pairs, 200)
  assert.equal(total.attempts, 5200)
})
