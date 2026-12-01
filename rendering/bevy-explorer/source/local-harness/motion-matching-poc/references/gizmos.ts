import { engine, Material, MeshRenderer, Transform, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'

const xAxis = { x: 1, y: 0, z: 0 }
const yAxis = { x: 0, y: 1, z: 0 }
const colors = {
  predicted: { r: .04, g: .75, b: 1, a: 1 },
  matched: { r: 1, g: .63, b: .13, a: 1 },
  input: { r: .25, g: .95, b: .4, a: 1 },
  velocity: { r: .88, g: .28, b: .68, a: 1 },
  facing: { r: 1, g: .86, b: .2, a: 1 },
  trail: { r: .65, g: .70, b: 1, a: 1 },
  candidate: { r: .47, g: .27, b: .67, a: 1 },
}

function line(kind: keyof typeof colors, tip = false) {
  const entity = engine.addEntity()
  Transform.create(entity)
  if (tip) MeshRenderer.setCylinder(entity, .5, 0)
  else MeshRenderer.setBox(entity)
  Material.setBasicMaterial(entity, { diffuseColor: colors[kind] })
  VisibilityComponent.create(entity, { visible: false })
  return entity
}

type Arrow = { line: Entity, tip: Entity }
const arrow = (kind: keyof typeof colors): Arrow => ({ line: line(kind), tip: line(kind, true) })

function draw(entity: Entity, a: Vector3, b: Vector3, width: number) {
  const delta = Vector3.subtract(b, a)
  const length = Vector3.length(delta)
  VisibilityComponent.getMutable(entity).visible = length > .012
  if (length <= .012) return
  const t = Transform.getMutable(entity)
  t.position = Vector3.scale(Vector3.add(a, b), .5)
  t.scale = { x: length, y: width, z: width }
  t.rotation = Quaternion.fromToRotation(xAxis, delta)
}

function drawArrow(item: Arrow, from: Vector3, to: Vector3, width: number) {
  const delta = Vector3.subtract(to, from)
  const length = Vector3.length(delta)
  VisibilityComponent.getMutable(item.tip).visible = length > .025
  if (length <= .025) { draw(item.line, from, to, width); return }
  const size = Math.min(width * 5, length * .62)
  draw(item.line, from, Vector3.subtract(to,Vector3.scale(delta,size/length)), width)
  const transform = Transform.getMutable(item.tip)
  transform.position = Vector3.subtract(to, Vector3.scale(delta, size / (2 * length)))
  transform.rotation = Quaternion.fromToRotation(yAxis, delta)
  transform.scale = { x: width * 3.5, y: size, z: width * 3.5 }
}

export function movementGizmos() {
  const poseLines: Entity[] = []
  let lastPoses: {points: Vector3[],selected: boolean}[] | undefined
  const predicted: Arrow[] = [], matched: Arrow[] = [], vectors: Arrow[] = []
  const alternatives: Arrow[][] = []
  let trail: Entity[] | undefined
  const history: Vector3[] = []
  const hide = (entities?: Entity[]) => {
    for (const entity of entities ?? []) {
      if (VisibilityComponent.get(entity).visible) VisibilityComponent.getMutable(entity).visible = false
    }
  }
  function hideArrows(items: Arrow[]) {
    for (const item of items) {
      for (const entity of [item.line, item.tip]) {
        if (VisibilityComponent.get(entity).visible) VisibilityComponent.getMutable(entity).visible = false
      }
    }
  }
  return {
    clear() { history.length = 0 },
    poses(origin: Vector3, offset: Vector3, joints: {parent:number}[], poses?: typeof lastPoses) {
      if (poses === lastPoses) return
      lastPoses = poses
      let n = 0
      for (const pose of poses ?? []) {
        const points = pose.points.map(p => ({x:origin.x+offset.x+p.x, y:origin.y+p.y, z:origin.z-offset.z-p.z}))
        const kind = pose.selected ? 'input' : 'candidate'
        for (let i=0;i<joints.length;i++) {
          if (joints[i].parent < 0) continue
          const entity = poseLines[n] ??= line(kind)
          Material.setBasicMaterial(entity,{diffuseColor:colors[kind]})
          draw(entity,points[joints[i].parent],points[i],.013)
          n++
        }
      }
      hide(poseLines.slice(n))
    },
    update(origin: Vector3, path: Float32Array, scale: number, xSign: number, zSign: number,
      motion: { x: number, z: number, vx: number, vz: number, facing: Vector3 }, options: {
        enabled: boolean, paths: boolean, vectors: boolean, trail: boolean, candidates: boolean
      }, hasMatch: boolean, candidates?: Float32Array[], candidateOffset?: Vector3) {
      const start = { ...origin, y: origin.y + .06 }
      if (options.enabled && options.paths) {
        const steps = path.length / 4
        const plot = (rows: Arrow[], kind: keyof typeof colors, points: Float32Array, count: number,
          offset: number, lift: number, width: number, shift?: Vector3) => {
          const anchor = { x:start.x + xSign*scale*(shift?.x ?? 0), y:start.y + lift,
            z:start.z + zSign*scale*(shift?.z ?? 0) }
          let a = anchor
          for (let i = 0; i < count; i++) {
            rows[i] ??= arrow(kind)
            const b = { x: anchor.x + xSign*scale*points[offset + 2*i], y: anchor.y,
              z: anchor.z + zSign*scale*points[offset + 2*i + 1] }
            drawArrow(rows[i], a, b, width)
            a = b
          }
          if (rows.length > count) hideArrows(rows.slice(count))
        }
        plot(predicted, 'predicted', path, steps, 0, .08, .024)
        if (hasMatch) plot(matched, 'matched', path, steps, steps * 2, .12, .024)
        else hideArrows(matched)
        const visible = options.candidates && candidates ? candidates : []
        for (const [i, points] of visible.entries()) {
          alternatives[i] ??= []
          plot(alternatives[i], 'candidate', points, points.length / 2, 0, .01 + i*.012, .010,candidateOffset)
        }
        for (let i = visible.length; i < alternatives.length; i++) hideArrows(alternatives[i])
      } else {
        hideArrows(predicted)
        hideArrows(matched)
        for (const candidate of alternatives) hideArrows(candidate)
      }

      if (options.enabled && options.vectors) {
        if (!vectors.length) vectors.push(arrow('input'), arrow('velocity'), arrow('facing'))
        const vector = (item: Arrow, x: number, z: number, height: number) => {
          const a = { ...start, y: start.y + height }
          drawArrow(item, a, { x: a.x + x, y: a.y, z: a.z + z }, .035)
        }
        vector(vectors[0], motion.x * .85, motion.z * .85, .08)
        vector(vectors[1], motion.vx * .25, motion.vz * .25, .13)
        vector(vectors[2], motion.facing.x*.62, motion.facing.z*.62, .19)
      } else hideArrows(vectors)

      if (options.enabled && options.trail) {
        trail ??= Array.from({ length: 14 }, () => line('trail'))
        const last = history[history.length - 1]
        if (!last || Vector3.distanceSquared(last, start) > .09) {
          history.push(start)
          if (history.length > 15) history.shift()
        }
        for (let i = 0; i < trail.length; i++) {
          if (i+1 < history.length) draw(trail[i], history[i], history[i+1], .018)
          else if (VisibilityComponent.get(trail[i]).visible) VisibilityComponent.getMutable(trail[i]).visible = false
        }
      } else { hide(trail); history.length = 0 }
    },
  }
}
