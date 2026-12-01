import {
  engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState, GltfNodeStateValue,
  Transform, VisibilityComponent, type Entity,
} from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { joints, rests } from './dcl-bind.ts'
import { source as sousaSource, rest as sousaRest } from './sousa-bind.ts'
import { source as orpanSource, rest as orpanRest } from './orpan-bind.ts'
import { source as emmSource, rest as emmRest } from './emm-bind.ts'
import { source as o3deSource, rest as o3deRest } from './o3de-bind.ts'
import { source as itsAshnSource, rest as itsAshnRest } from './itsashn-bind.ts'
import { source as gaspSource, rest as gaspRest } from './gasp-bind.ts'
import { source as kinemaSource, rest as kinemaRest } from './kinema-bind.ts'

const vec = ([x, y, z]: number[]): Vector3 => ({ x, y, z })
const quat = ([x, y, z, w]: number[]): Quaternion => ({ x, y, z, w })
const bind = joints.map((joint,i) => ({ ...joint, source:[...joint.source,sousaSource[i],orpanSource[i],emmSource[i],o3deSource[i],itsAshnSource[i],gaspSource[i],kinemaSource[i]],
  local: vec(joint.offset), bindRotation: quat(joint.rotation) }))
const sourceRests = [...rests,sousaRest,orpanRest,emmRest,o3deRest,itsAshnRest,gaspRest,kinemaRest]
const toes = bind.map((joint, i) => joint.name.endsWith('ToeBase') ? i : -1).filter(i => i >= 0)
const aim = bind.map(joint => {
  const child = /(?:Left|Right)(UpLeg|Leg|Foot|Shoulder|Arm|ForeArm)$/.exec(joint.name)
  if (!child) return undefined
  const next = { UpLeg: 'Leg', Leg: 'Foot', Foot: 'ToeBase', Shoulder: 'Arm', Arm: 'ForeArm', ForeArm: 'Hand' }
  return bind.find(bone => bone.name === joint.name.slice(0, -child[1].length) + next[child[1] as keyof typeof next])
})
const alignments = sourceRests.map((rest, kind) => bind.map(joint =>
  Quaternion.multiply(quat(rest.rotations[joint.source[kind]]),
    Quaternion.multiply(quat(rest.correction), joint.bindRotation))))
const halfTurn = { x: 0, y: 1, z: 0, w: 0 }
const [hip, spine, leftArm, rightArm] = ['Hips','Spine','LeftArm','RightArm']
  .map(name=>bind.findIndex(joint=>joint.name==='Avatar_'+name))
const upperBody=bind.flatMap((_,i)=>{
  let parent=i
  while (parent>=0 && parent!==spine) parent=bind[parent].parent
  return parent===spine ? [i] : []
})
const midpoint=(a:Vector3,b:Vector3)=>Vector3.scale(Vector3.add(a,b),.5)
const dot=(a:Vector3,b:Vector3)=>a.x*b.x+a.y*b.y+a.z*b.z

export function retargetAvatar() {
  const model = engine.addEntity()
  Transform.create(model)
  GltfContainer.create(model, { src: 'assets/DclRetarget.glb' })
  VisibilityComponent.create(model, { visible: false })
  const entities: Entity[] = []
  const positions = bind.map(() => Vector3.Zero())
  const rotations = bind.map(() => Quaternion.Identity())
  let ready = false

  function load() {
    if (ready) return true
    if (!entities.length) {
      const paths = GltfContainerLoadingState.getOrNull(model)?.nodePaths ?? []
      const links = bind.map(joint => paths.find(path => path.split('/').pop() === joint.name))
      if (!links.every(path => path !== undefined)) return false
      for (const path of links) {
        const entity = engine.addEntity()
        Transform.create(entity, { parent: model })
        GltfNode.create(entity, { path })
        entities.push(entity)
      }
    }
    ready = entities.every(entity => GltfNodeState.getOrNull(entity)?.state === GltfNodeStateValue.GNSV_READY)
    if (ready) {
      VisibilityComponent.getMutable(model).visible = true
      console.log('[mm-references] retarget BaseMale ready · ' + entities.length + ' joints')
    }
    return ready
  }

  return {
    model,
    update(kind: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10, state: Float32Array, orientation: Float32Array,
           visible: boolean, sourceTorso?: Vector3) {
      if (!load()) return
      if (VisibilityComponent.get(model).visible !== visible) VisibilityComponent.getMutable(model).visible = visible
      if (!visible) return
      const rest = sourceRests[kind]
      const current = Quaternion.Identity()
      const worldForward = kind===0 || kind===4 || kind===7 || kind===8 || kind===9 || kind===10 ? -1 : 1
      const reflectX = kind===7 || kind===8 || kind===9 || kind===10 ? -1 : 1
      const reflectZ = kind === 2 || kind === 6 ? -1 : 1
      for (let i = 0; i < bind.length; i++) {
        const { parent, source, local, position } = bind[i]
        const sourceJoint = source[kind]
        const offset = sourceJoint * 4
        current.x = reflectZ*orientation[offset]
        current.y = reflectX*reflectZ*orientation[offset + 1]
        current.z = reflectX*orientation[offset + 2]
        current.w = orientation[offset + 3]
        rotations[i] = Quaternion.multiply(current, alignments[kind][i])
        const aimAt = aim[i]
        if (aimAt) {
          const a = 7 + sourceJoint * 3, b = 7 + aimAt.source[kind] * 3
          const sourceDirection = { x: reflectX*(state[b]-state[a]), y: state[b+1]-state[a+1], z: reflectZ*(state[b+2]-state[a+2]) }
          const targetDirection = Vector3.rotate(aimAt.local, rotations[i])
          if (Vector3.lengthSquared(sourceDirection) > .000001) {
            rotations[i] = Quaternion.multiply(Quaternion.fromToRotation(targetDirection, sourceDirection), rotations[i])
          }
        }
        if (parent < 0) {
          const sourcePos = 7 + sourceJoint * 3
          positions[i] = { x: reflectX*(state[sourcePos] - state[0]) * rest.scale, y: position[1],
            z: reflectZ*(state[sourcePos + 2] - state[1]) * rest.scale }
        } else {
          positions[i] = Vector3.add(positions[parent], Vector3.rotate(local, rotations[parent]))
        }
      }
      if (kind===0 || kind===2 || kind===3 || kind===7 || kind===8 || kind===10) {
        const point=(i:number)=>{
          const at=7+3*bind[i].source[kind]
          return {x:reflectX*state[at],y:state[at+1],z:reflectZ*state[at+2]}
        }
        const axis=sourceTorso??Vector3.subtract(midpoint(point(leftArm),point(rightArm)),point(hip))
        const length=Math.hypot(axis.x,axis.y,axis.z)
        if (length>.0001) {
          const direction=Vector3.scale(axis,1/length)
          const pivot=positions[spine]
          const shoulder=Vector3.subtract(midpoint(positions[leftArm],positions[rightArm]),pivot)
          const fromHip=Vector3.subtract(pivot,positions[hip])
          // Where the source torso axis intersects the shoulder's reach from the spine.
          const projection=dot(fromHip,direction)
          const reach=projection**2+dot(shoulder,shoulder)-dot(fromHip,fromHip)
          if (reach>0) {
            const target=Vector3.subtract(Vector3.scale(direction,projection+Math.sqrt(reach)),fromHip)
            const swing=Quaternion.fromToRotation(shoulder,target)
            for (const i of upperBody) {
              positions[i]=Vector3.add(pivot,Vector3.rotate(Vector3.subtract(positions[i],pivot),swing))
              rotations[i]=Quaternion.multiply(swing,rotations[i])
            }
          }
        }
      }
      const floor = Math.min(...toes.map(i => positions[i].y))
      const sourceFloor = Math.min(...toes.map(i => state[8 + bind[i].source[kind] * 3]))
      const supportHeight = kind===4 ? Math.max(-.014,sourceFloor)+sousaRest.soleShift : Math.max(-.014,sourceFloor*rest.scale)
      const heightShift = supportHeight - floor
      for (let i = 0; i < entities.length; i++) {
        const t = Transform.getMutable(entities[i])
        const p = positions[i]
        const q = worldForward>0 ? rotations[i] : Quaternion.multiply(halfTurn, rotations[i])
        t.position.x = worldForward * p.x
        t.position.y = p.y + heightShift
        t.position.z = -worldForward * p.z
        t.rotation.x = -q.x
        t.rotation.y = -q.y
        t.rotation.z = q.z
        t.rotation.w = q.w
      }
    },
  }
}
