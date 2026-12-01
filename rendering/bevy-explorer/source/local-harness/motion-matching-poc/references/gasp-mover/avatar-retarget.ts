import {Quaternion, Vector3} from '@dcl/sdk/math'
import type {GaspAvatarPose} from './avatar-pose-wire.ts'

const canonicalBones = [
  'Hips','Spine','Spine1','Spine2','Neck','Head',
  'LeftShoulder','LeftArm','LeftForeArm','LeftHand',
  'RightShoulder','RightArm','RightForeArm','RightHand',
  'LeftUpLeg','LeftLeg','LeftFoot','LeftToeBase','RightUpLeg','RightLeg','RightFoot','RightToeBase',
].map(name=>'Avatar_'+name)

type BindJoint = {
  name: string
  parent: number
  position: readonly number[]
  rotation: readonly number[]
  offset: readonly number[]
}
type SourceBind = {scale: number, rotations: readonly (readonly number[])[], correction: readonly number[]}
type AvatarArmature = {rotation: Quaternion, translation: Vector3, scale: number, hips: Vector3}

const q = ([x,y,z,w]: readonly number[]): Quaternion => ({x,y,z,w})
const p = ([x,y,z]: readonly number[]): Vector3 => ({x,y,z})
const inverseUnit = ({x,y,z,w}:Quaternion): Quaternion => ({x:-x,y:-y,z:-z,w})

/** Retargets the source mannequin at body-local facing, before applying the avatar's world heading. */
export function createGaspAvatarRetarget(
  bind: readonly BindJoint[],
  source: readonly number[],
  rest: SourceBind,
  armature: Readonly<AvatarArmature>,
) {
  if (bind.length !== source.length || bind.length !== canonicalBones.length || !(armature.scale > 0) ||
      bind.some((joint,i)=>!canonicalBones.includes(joint.name) || joint.parent >= i || !rest.rotations[source[i]])) {
    throw new Error('Unsupported GASP retarget skeleton')
  }
  const aligns = bind.map((joint,i)=>Quaternion.multiply(q(rest.rotations[source[i]]),
    Quaternion.multiply(q(rest.correction),q(joint.rotation))))
  const armInverse = inverseUnit(armature.rotation)
  const offsets = bind.map(joint=>p(joint.offset))
  const childSuffix: Readonly<Record<string, string>> = {
    UpLeg:'Leg', Leg:'Foot', Foot:'ToeBase', Shoulder:'Arm', Arm:'ForeArm', ForeArm:'Hand',
  }
  const aim = bind.map(joint=>{
    const side = /^Avatar_(Left|Right)(.+)$/.exec(joint.name)
    if (!side || !childSuffix[side[2]]) return -1
    return bind.findIndex(bone=>bone.name==='Avatar_'+side[1]+childSuffix[side[2]])
  })
  const toeIndices = bind.flatMap((joint,i)=>joint.name.endsWith('ToeBase') ? [i] : [])
  const hip = bind.findIndex(joint=>joint.name==='Avatar_Hips')
  const positions = bind.map(()=>Vector3.Zero())
  const rotations = bind.map(()=>Quaternion.Identity())
  const directions = bind.map(()=>Vector3.Zero())
  const wireRotations = bind.map(joint=>({bone:canonicalBones.indexOf(joint.name)+1,rotation:Quaternion.Identity()}))
  const wirePose = {rotations:wireRotations,hipsOffset:Vector3.Zero()}

  function retarget(componentPose: Float32Array): GaspAvatarPose {
    // The sample's mannequin mesh is mounted at -90° around Unreal Z.
    const s = -Math.SQRT1_2, c = Math.SQRT1_2
    for (let i=0; i<source.length; i++) {
      const offset=source[i]*7
      directions[i].x=componentPose[offset]*.01
      directions[i].y=componentPose[offset+2]*.01
      directions[i].z=componentPose[offset+1]*.01
      const [x,y,z,w]=componentPose.subarray(offset+3,offset+7)
      const basis = {x:c*y+s*x,y:-(c*z+s*w),z:-(c*x-s*y),w:c*w-s*z}
      rotations[i] = Quaternion.multiply(basis,aligns[i])
    }

    for (let i=0; i<bind.length; i++) {
      const {parent,position}=bind[i], child=aim[i]
      if (child>=0) {
        const desired=Vector3.subtract(directions[child],directions[i])
        if (Vector3.lengthSquared(desired)>1e-9) {
          const current=Vector3.rotate(offsets[child],rotations[i])
          rotations[i]=Quaternion.multiply(Quaternion.fromToRotation(current,desired),rotations[i])
        }
      }
      if (parent<0) {
        positions[i] = Vector3.scale(directions[i],rest.scale)
        positions[i].y=position[1]
      } else {
        positions[i]=Vector3.add(positions[parent],Vector3.rotate(offsets[i],rotations[parent]))
      }
      const inverse = parent<0 ? armInverse : inverseUnit(rotations[parent])
      wireRotations[i].rotation=Quaternion.normalize(Quaternion.multiply(inverse,rotations[i]))
    }

    const sourceFloor = Math.min(...toeIndices.map(i=>directions[i].y))
    const targetFloor = Math.min(...toeIndices.map(i=>positions[i].y))
    positions[hip].y+=Math.max(-.014,sourceFloor*rest.scale)-targetFloor
    const hips=Vector3.scale(Vector3.rotate(Vector3.subtract(positions[hip],armature.translation),armInverse),1/armature.scale)
    wirePose.hipsOffset=Vector3.subtract(hips,armature.hips)
    return wirePose
  }

  return retarget
}
