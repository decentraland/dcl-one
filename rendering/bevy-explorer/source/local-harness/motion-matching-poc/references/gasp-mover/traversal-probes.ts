import { ColliderLayer, engine, Raycast, RaycastQueryType, RaycastResult, Transform } from '@dcl/sdk/ecs'

type Point = { x: number; y: number; z: number }
type Role = 'face' | 'top' | 'rear' | 'floor'
type Surface = { position: Point; normal: Point }
export type GaspLandingRejection = 'miss' | 'below-support' | 'steep'

export type GaspTraversalProbeInput = {
  /** Player feet and intent in the casting scene's SDK coordinates, in metres. */
  feet: Readonly<Point>
  forward: Readonly<Point>
  reach?: number
  /** Authored montage distances past the back edge, in metres. */
  landingOffsets?: readonly number[]
}

type Ray = {
  role: Role
  timestamp: number
  origin: Point
  direction: Point
  distance: number
  landingOffset?: number
}

type Sample = Ray & { tick: number; hit?: Surface & { distance: number } }
type Outcome =
  | { kind: 'miss'; reason: 'no-front' | 'no-top' | 'height' | 'timeout' }
  | {
      kind: 'geometry'
      /** Horizontal wall-normal direction into the obstacle, in SDK axes. */
      forward: Point
      front: Surface
      top: Surface
      rear?: Surface
      floor?: Surface
      lowerFloor?:Surface
      landingFloors: ReadonlyMap<number, Surface>
      landingRejections: ReadonlyMap<number, GaspLandingRejection>
      rise: number
      depth?: number
    }

export type GaspTraversalProbeResult = Outcome & {
  id: number
  feet: Point
  samples: readonly Sample[]
}

type Request = {
  id: number
  feet: Point
  intent: Point
  floorOffsets: readonly (number | undefined)[]
  nextFloor: number
  phase: 'face' | 'edges' | 'floor'
  wait: number
  samples: Sample[]
  forward?: Point
  front?: Surface
  top?: Surface
  rear?: Surface
  rise?: number
  depth?: number
}

const WALL_HEIGHT = .34
const MAX_RISE = 2.75
// The stock 2.5 m climb starts on a platform 6.012 m deep.
const MAX_DEPTH = 6.5
const MAX_DROP = 4
const INSET = .025
const DOWN = { x: 0, y: -1, z: 0 }

const along = (at: Point, dir: Point, metres: number): Point => ({
  x: at.x + dir.x * metres, y: at.y + dir.y * metres, z: at.z + dir.z * metres
})
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y + a.z * b.z
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const horizontal = (v: Point): Point => {
  const length = Math.hypot(v.x, v.z)
  return { x: v.x / length, y: 0, z: v.z / length }
}
const raised = (at: Point, y: number): Point => ({ x: at.x, y, z: at.z })

/** Finds the new support surface after the physical capsule walks off an edge. */
export function createGaspFloorProbe() {
  const entity=engine.addEntity()
  Transform.create(entity)
  let serial=0,pending:{timestamp:number,origin:Point}|undefined
  function reset(){
    if(pending)Raycast.deleteFrom(entity)
    pending=undefined
  }
  function request(feet:Readonly<Point>){
    if(pending)return
    const origin=raised(feet,feet.y+.06),timestamp=++serial
    pending={timestamp,origin}
    Transform.getMutable(entity).position=origin
    Raycast.createOrReplace(entity,{timestamp,direction:{$case:'globalDirection',globalDirection:DOWN},
      maxDistance:6,queryType:RaycastQueryType.RQT_HIT_FIRST,collisionMask:ColliderLayer.CL_PHYSICS,
      includeWorld:true,continuous:false})
  }
  function poll(feet:Readonly<Point>){
    if(!pending)return
    const reply=RaycastResult.getOrNull(entity)
    if(reply?.timestamp!==pending.timestamp||!reply.globalOrigin||distance(reply.globalOrigin,pending.origin)>.003)return
    const advance=Math.hypot(feet.x-pending.origin.x,feet.z-pending.origin.z)
    const hit=reply.hits[0]
    reset()
    if(advance<.4&&hit?.position&&(hit.normalHit?.y??0)>.55)return hit.position.y
  }
  return {request,poll,reset,dispose(){engine.removeEntity(entity)}}
}

/** One non-continuous set per traversal attempt. Poll once per SDK update. */
export function createGaspTraversalProbes() {
  const slots = [engine.addEntity(), engine.addEntity()].map(entity => {
    Transform.create(entity)
    return { entity, ray: undefined as Ray | undefined }
  })
  let serial = 0
  let active: Request | undefined

  function cast(index: number, role: Role, origin: Point, direction: Point, distance: number, landingOffset?: number) {
    const slot = slots[index]
    const timestamp = ++serial >>> 0
    slot.ray = { role, timestamp, origin, direction, distance, landingOffset }
    Transform.getMutable(slot.entity).position = { ...origin }
    Raycast.createOrReplace(slot.entity, {
      timestamp,
      direction: { $case: 'globalDirection', globalDirection: direction },
      maxDistance: distance,
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      collisionMask: ColliderLayer.CL_PHYSICS,
      includeWorld: true,
      continuous: false
    })
  }

  function cancel() {
    active = undefined
    for (const slot of slots) {
      if (slot.ray) Raycast.deleteFrom(slot.entity)
      slot.ray = undefined
    }
  }

  function request(input: GaspTraversalProbeInput): number | undefined {
    if (active) return
    const { feet, forward, reach = 1.5, landingOffsets = [] } = input
    if (![feet.x, feet.y, feet.z, forward.x, forward.z, reach].every(Number.isFinite) ||
        Math.hypot(forward.x, forward.z) < .001 || reach <= 0 ||
        landingOffsets.some(offset => !Number.isFinite(offset) || offset <= 0)) {
      throw new Error('Invalid GASP traversal probe request')
    }
    const id = ++serial >>> 0
    const intent = horizontal(forward)
    active = { id, feet: { ...feet }, intent, floorOffsets: [undefined, ...landingOffsets],
      nextFloor: 0, phase: 'face', wait: 0, samples: [] }
    cast(0, 'face', raised(feet, feet.y + WALL_HEIGHT), intent, reach)
    return id
  }

  function finish(state: Request, value: Outcome): GaspTraversalProbeResult {
    cancel()
    return { id: state.id, feet: state.feet, samples: state.samples, ...value }
  }

  function poll(): GaspTraversalProbeResult | undefined {
    const state = active
    if (!state) return
    for (const slot of slots) {
      const ray = slot.ray
      if (!ray) continue
      const reply = RaycastResult.getOrNull(slot.entity)
      // Old RaycastResults stay on reused entities until the engine publishes the next one.
      if (reply?.timestamp !== ray.timestamp || !reply.globalOrigin || !reply.direction ||
          !(distance(reply.globalOrigin, ray.origin) <= .003) || !(distance(reply.direction, ray.direction) <= .003)) continue
      const value = reply.hits[0]
      const hit = value?.position && value.normalHit && value.length >= 0 && value.length <= ray.distance + .001
        ? { position: { ...value.position }, normal: { ...value.normalHit }, distance: value.length }
        : undefined
      state.samples.push({ ...ray, tick: reply.tickNumber, hit })
      Raycast.deleteFrom(slot.entity)
      slot.ray = undefined
    }
    if (slots.some(slot => slot.ray)) {
      if (++state.wait > 24) return finish(state, { kind: 'miss', reason: 'timeout' })
      return
    }
    state.wait = 0
    const hit = (role: Role) => state.samples.find(sample => sample.role === role)?.hit

    if (state.phase === 'face') {
      const face = hit('face')
      if (!face || face.distance < INSET || Math.abs(face.normal.y) > .25 || dot(face.normal, state.intent) > -.5) {
        return finish(state, { kind: 'miss', reason: 'no-front' })
      }
      const forward = horizontal({ x: -face.normal.x, y: 0, z: -face.normal.z })
      state.forward = forward
      state.phase = 'edges'
      // A low horizontal face gives the edge X/Z. A down-ray just inside
      // supplies its top height. The reverse side search shares this update.
      const topOrigin = along(raised(face.position, state.feet.y + MAX_RISE + INSET), forward, INSET)
      cast(0, 'top', topOrigin, DOWN, MAX_RISE + INSET * 2)
      cast(1, 'rear', along(face.position, forward, MAX_DEPTH + INSET),
        { x: -forward.x, y: 0, z: -forward.z }, MAX_DEPTH + INSET)
      return
    }

    if (state.phase === 'edges') {
      const face = hit('face')!
      const top = hit('top')
      if (!top || top.normal.y < .8 || top.distance < INSET) return finish(state, { kind: 'miss', reason: 'no-top' })
      const rise = top.position.y - state.feet.y
      if (rise < WALL_HEIGHT || rise > MAX_RISE) return finish(state, { kind: 'miss', reason: 'height' })
      state.top = top
      state.front = { position: raised(face.position, top.position.y), normal: face.normal }
      state.rise = rise
      const rear = hit('rear')
      const forward = state.forward!
      const depth = rear ? dot({
        x: rear.position.x - face.position.x, y: 0, z: rear.position.z - face.position.z
      }, forward) : 0
      if (rear && rear.distance > INSET && Math.abs(rear.normal.y) < .25 &&
          dot(rear.normal, forward) > .7 && depth > INSET && depth <= MAX_DEPTH) {
        state.rear = { position: raised(rear.position, top.position.y), normal: rear.normal }
        state.depth = depth
        state.phase = 'floor'
      }
    }

    if (state.phase === 'floor' && state.nextFloor < state.floorOffsets.length) {
      const front = state.front!, forward = state.forward!, depth = state.depth!
      // The chooser uses the 35 cm sample. Warp targets use their own samples.
      for (let i = 0; i < slots.length && state.nextFloor < state.floorOffsets.length; i++) {
        const offset = state.floorOffsets[state.nextFloor++]
        const landing = depth + (offset ?? .35)
        const origin = along(raised(front.position, front.position.y + INSET), forward, landing)
        cast(i, 'floor', origin, DOWN, state.rise! + MAX_DROP, offset)
      }
      return
    }

    const surface = state.samples.find(({ role, landingOffset }) => role === 'floor' && landingOffset === undefined)?.hit
    const landingSurface = surface && surface.normal.y >= .8 ? surface : undefined
    const lowerFloor=landingSurface&&landingSurface.position.y<state.feet.y-INSET?landingSurface:undefined
    const floor=lowerFloor?undefined:landingSurface
    const landingFloors = new Map<number, Surface>()
    const landingRejections = new Map<number, GaspLandingRejection>()
    for (const { landingOffset, hit } of state.samples) {
      if (landingOffset === undefined) continue
      if (!hit) landingRejections.set(landingOffset, 'miss')
      else if (!(hit.normal.y >= .8)) landingRejections.set(landingOffset, 'steep')
      else if (!(hit.position.y >= state.feet.y - INSET)) landingRejections.set(landingOffset, 'below-support')
      else landingFloors.set(landingOffset, hit)
    }
    return finish(state, {
      kind: 'geometry', forward: state.forward!, front: state.front!, top: state.top!,
      rear: state.rear, floor, lowerFloor, landingFloors, landingRejections, rise: state.rise!, depth: state.depth
    })
  }

  function dispose() {
    cancel()
    for (const { entity } of slots) engine.removeEntity(entity)
  }

  return { request, poll, cancel, dispose }
}
