import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const planar = ([x, y]) => Math.hypot(x, y)
const dot = ([x, y], [u, v]) => x*u + y*v
const name = asset => asset?.split('.').at(-1) ?? null
const ms = ticks => ticks * 1000 / 60
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))

function yaw([,,,x,y,z,w]) {
  return Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z))
}

function yawChange(frames, transform) {
  return frames.slice(1).reduce((sum, frame, i) =>
    sum+wrap(yaw(transform(frame))-yaw(transform(frames[i]))),0)*180/Math.PI
}

export async function readGaspCapture(file) {
  const [header,...records] = (await readFile(file, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
  const end = records.pop()
  assert(header.type === 'header' && header.fps === 60 && end?.type === 'complete')
  assert.equal(records.length, end.frames)
  return { header, frames: records }
}

function currentStack(frame, movement) {
  const main = frame.blendStackSources.find(source => source.role === 'main' &&
    source.mesh === frame.mesh && source.animBlueprint.includes('SandboxCharacter_'+movement+'_ABP'))
  const kind = movement === 'Mover' ? 'AnimNode_BlendStack' : 'AnimNode_MotionMatching'
  return main?.nodes.find(node => node.kind === kind && node.asset)
}

function axis(input) {
  const angle = input.cameraYawDegrees * Math.PI / 180
  return [input.forward*Math.cos(angle)-input.right*Math.sin(angle),
    input.forward*Math.sin(angle)+input.right*Math.cos(angle)]
}

function eventSummary(frames, movement, initialAxis, targetAxis, edge, limit) {
  const before = frames[edge-1]
  const after = frames.slice(edge, limit)
  const initialSpeed = planar(before.velocity)
  const previousStack = currentStack(before, movement)
  const changed = after.find(frame => {
    const stack = currentStack(frame, movement)
    return stack && stack.asset !== previousStack?.asset
  })
  const selected = changed && currentStack(changed, movement)
  const moving = planar(targetAxis) > 0
  const nativeInput = after.find(frame => frame.moverInput &&
    (moving ? dot(frame.moverInput, targetAxis) > .1 : planar(frame.moverInput) < .01))
  const speedCrossing = after.find(frame =>
    moving ? dot(frame.velocity, targetAxis)/planar(targetAxis) > 10 : planar(frame.velocity) <= 10)
  const desiredTurn = Math.atan2(initialAxis[0]*targetAxis[1]-initialAxis[1]*targetAxis[0],dot(initialAxis,targetAxis))
  const readableGoal = planar(initialAxis) > 0 && moving && Math.abs(desiredTurn) > .01
  const facingDelay = transform => {
    if (!readableGoal) return null
    const start = yaw(transform(before))
    const matched = after.find(frame => Math.abs(wrap(yaw(transform(frame))-start-desiredTurn)) <= Math.PI/9)
    return matched ? ms(matched.tick-edge) : null
  }
  const blendHalf = selected && after.find(frame => {
    const stack = currentStack(frame, movement)
    return stack?.asset === selected.asset && (stack.players?.[0]?.blendInWeight ?? 0) >= .5
  })
  const overshoot = planar(initialAxis) > 0 ? Math.max(0, ...after.map(frame =>
    dot([frame.actor[0]-before.actor[0],frame.actor[1]-before.actor[1]],initialAxis)/planar(initialAxis))) : 0
  const stopDistance = !moving && speedCrossing ? Math.hypot(speedCrossing.actor[0]-before.actor[0],
    speedCrossing.actor[1]-before.actor[1])/100 : null
  return {
    tick: edge, from: initialAxis, to: targetAxis, initialSpeedMps: initialSpeed/100,
    inputDelayMs: nativeInput ? ms(nativeInput.tick-edge) : null,
    velocityChangeMs: speedCrossing ? ms(speedCrossing.tick-edge) : null,
    previousClip: name(previousStack?.asset),
    clip: name(selected?.asset), clipDelayMs: changed ? ms(changed.tick-edge) : null,
    phaseSec: selected?.phaseSec ?? null, clipBlendHalfMs: blendHalf ? ms(blendHalf.tick-edge) : null,
    mirror: selected?.players?.[0]?.mirror ?? null,
    capsuleTurnMs: facingDelay(frame => frame.actor),
    visibleRootTurnMs: facingDelay(frame => frame.joints.root ?? frame.meshWorld),
    forwardOvershootM: overshoot/100, stopDistanceM: stopDistance,
  }
}

export function describeGaspCapture({header, frames}) {
  assert(frames.length > 1)
  const edges = []
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i-1].input, b = frames[i].input
    if (a.forward !== b.forward || a.right !== b.right) edges.push(i)
  }
  const transitions = Object.entries(Object.groupBy(frames.flatMap(frame => {
    const asset = currentStack(frame, header.movement)?.asset
    return asset ? [name(asset)] : []
  }), asset => asset)).map(([asset, seen]) => ({asset, frames: seen.length}))
  return {
    scenario: header.tape.name, movement: header.movement, world: header.world, frames: frames.length,
    groundedFrames: frames.filter(frame => frame.grounded).length, skeletonBones: Object.keys(frames[0].joints).length,
    peakSpeedMps: Math.max(...frames.map(frame => planar(frame.velocity)))/100,
    capsuleYawDeltaDeg: yawChange(frames, frame => frame.actor),
    visibleRootYawDeltaDeg: yawChange(frames, frame => frame.joints.root ?? frame.meshWorld),
    locStackFrames: transitions.reduce((total, row) => total + row.frames, 0), transitions,
    events: edges.map((edge, i) => eventSummary(frames, header.movement, axis(frames[edge-1].input),
      axis(frames[edge].input), edge, edges[i+1] ?? frames.length)),
  }
}

const distance = (a, b) => Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2])

function orientationDistance(a, b) {
  const qa = a.slice(3), qb = b.slice(3)
  const between = Math.min(Math.hypot(...qa.map((x,i) => x-qb[i])),Math.hypot(...qa.map((x,i) => x+qb[i])))
  return 4 * Math.asin(Math.min(1,between/2)) * 180/Math.PI
}

export function compareGaspCaptures(a, b) {
  assert.equal(a.header.pawn, b.header.pawn)
  assert.equal(a.header.world, b.header.world)
  assert.equal(a.header.tape.name, b.header.tape.name)
  assert.equal(a.frames.length, b.frames.length)
  let root = 0, velocity = 0, jointMax = 0, footMax = 0, joints = 0, sameClip = 0, phaseMax = 0
  let jointSquares = 0, rootRotation = 0, jointOrientation = 0, consumedInputMatches = 0, actionMatches = 0
  for (const [i, x] of a.frames.entries()) {
    const y = b.frames[i]
    assert.deepEqual(x.input, y.input, 'Capture received different replay input at '+i)
    root = Math.max(root, distance(x.actor,y.actor))
    rootRotation = Math.max(rootRotation,orientationDistance(x.actor,y.actor))
    velocity = Math.max(velocity, distance(x.velocity,y.velocity))
    if (x.moverInput && JSON.stringify(x.moverInput) === JSON.stringify(y.moverInput)) consumedInputMatches++
    if (JSON.stringify(x.actions) === JSON.stringify(y.actions)) actionMatches++
    const p = currentStack(x, a.header.movement), q = currentStack(y, b.header.movement)
    if (p?.asset && p.asset === q?.asset) {
      sameClip++
      phaseMax = Math.max(phaseMax, Math.abs(p.phaseSec-q.phaseSec))
    }
    for (const [bone, transform] of Object.entries(x.joints)) {
      assert(y.joints[bone], 'Missing joint in comparison: '+bone)
      const error = distance(transform,y.joints[bone])
      jointMax = Math.max(jointMax,error)
      jointOrientation = Math.max(jointOrientation,orientationDistance(transform,y.joints[bone]))
      if (/^(foot|ball)_[lr]$/.test(bone)) footMax = Math.max(footMax,error)
      jointSquares += error**2
      joints++
    }
  }
  return {
    frames: a.frames.length, sameClip, actionMatches,
    consumedInputMatches: a.header.movement === 'Mover' ? consumedInputMatches : null,
    rootMaxMm: root*10, rootRotationMaxDeg: rootRotation,
    velocityMaxMps: velocity/100, jointRotationMaxDeg: jointOrientation,
    phaseMaxMs: phaseMax*1000, jointPositionRmsMm: Math.sqrt(jointSquares/joints)*10,
    jointPositionMaxMm: jointMax*10, footPositionMaxMm: footMax*10,
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const paths = process.argv.slice(2)
  assert(paths.length, 'Pass GASP captures, or --compare followed by two captures')
  if (paths[0] === '--compare') {
    assert.equal(paths.length, 3)
    console.log(JSON.stringify(compareGaspCaptures(...await Promise.all(paths.slice(1).map(readGaspCapture))),null,2))
  } else {
    for (const path of paths) console.log(JSON.stringify(describeGaspCapture(await readGaspCapture(path)),null,2))
  }
}
