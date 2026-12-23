import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialState, snap, State, step, stickOf } from '../src/horizontal'

test('a stick gives its direction, z forward, and how far it is pushed', () => {
  const stick = stickOf({ x: 0.3, y: 0.4 })!
  assert.ok(Math.abs(stick.x - 0.6) < 1e-9 && Math.abs(stick.z - 0.8) < 1e-9 && Math.abs(stick.push - 0.5) < 1e-9)
})

test('a stick past its range counts as pushed all the way', () => {
  assert.equal(stickOf({ x: 1, y: 1 })!.push, 1)
})

test('no stick, a stick at rest and one that is not a number leave the move to the keys', () => {
  for (const stick of [undefined, { x: 0, y: 0 }, { x: NaN, y: 1 }, { x: Infinity, y: 1 }]) assert.equal(stickOf(stick), undefined)
})

const JOG = 8

// The axis speeds after `frames` frames of 1/60 s with the stick pushed all the way, `deg` degrees to the right of forward.
// The axes go through `snap` as the scene's input does, so a stick on an axis leaves the other at exactly 0.
function push(s: State, deg: number, frames: number, limit = JOG) {
  const { x, z } = stickOf({ x: Math.sin(deg * Math.PI / 180), y: Math.cos(deg * Math.PI / 180) })!
  let slowest = Infinity
  for (let i = 0; i < frames; i++) {
    step(s, { x: snap(x), z: snap(z), limit, grounded: true, stick: true }, 1 / 60, true)
    slowest = Math.min(slowest, Math.hypot(s.ax, s.az))
  }
  return slowest
}

test('a stick flicked to the side keeps most of the speed, also when it lands exactly on the axis', () => {
  for (const deg of [89, 90, 91]) {
    const s = initialState()
    push(s, 0, 60)
    assert.ok(push(s, deg, 40) > JOG * 0.65, `${deg} degrees`)
    assert.ok(Math.abs(Math.hypot(s.ax, s.az) - JOG) < 0.05, `${deg} degrees`)
  }
})

test('a stick pulled back turns the move at once', () => {
  const s = initialState()
  push(s, 0, 60)
  assert.ok(push(s, 180, 1) > JOG * 0.99)
  assert.ok(s.az < 0)
})

// The heading in degrees, to the right of forward.
const heading = (s: State) => Math.atan2(s.ax, s.az) * 180 / Math.PI

test('from rest the move points where the stick does, from the first frame', () => {
  for (const pushed of [1, 0.3]) {
    for (const deg of [0, 10, 30, 45, 60, 80, 90, 135, 170, -30]) {
      const s = initialState()
      for (let i = 1; i <= 40; i++) {
        push(s, deg, 1, JOG * pushed)
        assert.ok(Math.abs(heading(s) - deg) < 0.1, `${deg} degrees, frame ${i}: ${heading(s)}`)
      }
      assert.ok(Math.abs(Math.hypot(s.ax, s.az) - JOG * pushed) < 0.05, `${deg} degrees`)
    }
  }
})

test('a stick turned in circles is followed closely', () => {
  for (const [seconds, lag] of [[2.4, 1], [2, 1], [1.8, 10]]) {
    const s = initialState()
    let worst = 0
    for (let i = 0; i < 600; i++) {
      const deg = i / 60 / seconds * 360
      push(s, deg, 1)
      if (i > 200) worst = Math.max(worst, Math.abs((deg - heading(s) + 180) % 360 - 180))
    }
    assert.ok(worst < lag, `a turn in ${seconds} s: ${worst} degrees behind`)
  }
})

test('a stick flicked past the side turns the move there without first throwing it back', () => {
  for (const frames of [1, 5]) {
    for (const deg of [89, 91, 100, 120, 150]) {
      const s = initialState()
      push(s, 0, 60)
      let last = 0
      for (let i = 1; i <= 60; i++) {
        push(s, deg * Math.min(1, i / frames), 1)
        const at = heading(s)
        // it goes from forward to the stick the short way, never past the stick nor back toward forward
        assert.ok(at > last - 1e-6 && at < deg + 1e-6, `${deg} degrees over ${frames}, frame ${i}: ${last} to ${at}`)
        last = at
      }
      assert.ok(deg - last < 1, `${deg} degrees over ${frames}: ends at ${last}`)
    }
  }
  // a stick 2 degrees further starts the turn at most a few degrees further, across the side as anywhere else
  const first = (deg: number) => { const s = initialState(); push(s, 0, 60); push(s, deg, 1); return heading(s) }
  for (let deg = 60; deg < 178; deg += 2) assert.ok(Math.abs(first(deg + 2) - first(deg)) < 6, `${deg}: ${first(deg)} to ${first(deg + 2)}`)
  assert.ok(first(91) < 6, `91 degrees: ${first(91)}`)
})

test('a stick rolled past an axis does not throw the move to the other side', () => {
  const s = initialState()
  push(s, 20, 60)
  const before = s.ax
  push(s, -5, 1)
  assert.ok(s.ax > 0 && s.ax < before)
})
