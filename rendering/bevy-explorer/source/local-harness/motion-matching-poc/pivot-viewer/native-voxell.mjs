import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const degrees = Math.PI / 180
const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))

const moving = [
  { gait: 'walk', label: 'Walk · from the database', left: 'bvh/Walk/Walking Turn Left 180.bvh',
    right: 'bvh/Walk/Waking Turn Right 180.bvh' },
  { gait: 'run', label: 'Run · source BVH outside the database', left: 'bvh_not_use/Run/Running Turn Left 180.bvh',
    right: 'bvh_not_use/Run/Running Turn Right 180.bvh' },
]

function parseBvh(source, name) {
  const [hierarchy, motion] = source.trim().split(/\bMOTION\s+/)
  const tokens = hierarchy.match(/[^\s{}]+|[{}]/g)
  const bones = []
  let token = 0, stride = 0

  function expect(value) {
    if (tokens[token++] !== value) throw Error('Invalid Voxell BVH '+name+' near '+value)
  }

  function joint(parent) {
    const index = bones.length
    const boneName = tokens[token++]
    expect('{')
    expect('OFFSET')
    const offset = tokens.slice(token, token+3).map(Number)
    token += 3
    expect('CHANNELS')
    const count = Number(tokens[token++])
    const channels = tokens.slice(token, token+count)
    token += count
    bones.push({ name: boneName, parent, offset, axes: new Map(channels.map((axis, i) => [axis, stride+i])) })
    stride += count
    while (tokens[token] === 'JOINT') {
      token++
      joint(index)
    }
    if (tokens[token] === 'End') {
      expect('End')
      expect('Site')
      expect('{')
      expect('OFFSET')
      token += 3
      expect('}')
    }
    expect('}')
  }

  expect('HIERARCHY')
  expect('ROOT')
  joint(-1)
  const [, countText, deltaText, samples] = motion.match(/^Frames:\s*(\d+)\s+Frame Time:\s*([\d.]+)\s+([\s\S]+)$/)
  const rate = 1 / Number(deltaText)
  const frames = samples.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number))
  if (frames.length !== Number(countText) || !frames.every(row => row.length === stride && row.every(Number.isFinite))) {
    throw Error('Invalid Voxell BVH frame data: '+name)
  }
  return { bones, frames, rate }
}

function convertTake({ bones, frames, rate }, { Euler, Quaternion, Vector3 }, bind) {
  const drive = new Vector3(), forward = new Vector3(), up = new Vector3(0, 1, 0)
  const euler = new Euler(0, 0, 0, 'XYZ')
  const positions = bones.map(() => new Vector3())
  const rotations = bones.map(() => new Quaternion())
  const origin = new Vector3()
  const root = []
  const poses = new Float32Array(frames.length * bones.length * 7)
  let firstYaw = 0, yaw = 0
  for (const [frame, samples] of frames.entries()) {
    for (const [i, bone] of bones.entries()) {
      const { axes, parent, offset } = bone
      const channel = (name, fallback = 0) => samples[axes.get(name)] ?? fallback
      const q = rotations[i].setFromEuler(euler.set(channel('Xrotation')*degrees,
        channel('Yrotation')*degrees, channel('Zrotation')*degrees, 'XYZ')).normalize()
      const p = positions[i].set(channel('Xposition', offset[0])*.01,
        channel('Yposition', offset[1])*.01, channel('Zposition', offset[2])*.01)
      if (parent >= 0) {
        p.applyQuaternion(rotations[parent]).add(positions[parent])
        q.premultiply(rotations[parent])
      } else {
        forward.set(0, 0, 1).applyQuaternion(q)
        const heading = Math.atan2(forward.x, forward.z)
        if (frame === 0) {
          origin.copy(p)
          firstYaw = heading
        }
        yaw += wrap(heading - firstYaw - yaw)
        drive.copy(p).sub(origin).applyAxisAngle(up, -firstYaw)
        root.push([frame/rate, drive.x, 0, drive.z, yaw])
        // Match upstream's root split: XZ and yaw drive the actor, Y and pelvis tilt stay in the rig.
        p.x = bind[0]
        p.z = bind[2]
        q.premultiply(new Quaternion().setFromAxisAngle(up, -heading))
      }
      const target = (frame * bones.length + i) * 7
      p.toArray(poses, target)
      q.toArray(poses, target+3)
    }
  }
  return { root, poses }
}

export async function nativeVoxell(local, files, math) {
  const assets = join(local, 'voxell-upstream/assets')
  const modelPath = join(local, 'dcl-retarget/Voxell.glb')
  const glb = await readFile(modelPath)
  const model = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)))
  const scene = model.scenes[model.scene ?? 0]
  const rig = new Map(scene.nodes.map(index => [model.nodes[index].name, model.nodes[index]]))
  const hips = rig.get('Model_Hips')?.translation
  if (!hips) throw Error('Voxell meter-scaled flat rig is missing hips')
  files.set('voxell-body.glb', modelPath)
  const takes = moving.map(take => ({ ...take, folder: assets }))
  const idleFolder = join(local, 'voxell-pivot')
  const idle = { gait: 'idle', label: 'Idle · source FBX', folder: idleFolder,
    left: 'Left Turn 180.normalized.bvh', right: 'Right Turn 180.normalized.bvh' }
  const idleAvailable = await Promise.all([idle.left, idle.right].map(file => access(join(idleFolder, file))))
    .then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false })
  if (idleAvailable) takes.push(idle)
  return Promise.all(takes.map(async ({ gait, label, folder, left, right }) => {
    const stationary = gait === 'idle'
    const pair = await Promise.all([[1, left], [-1, right]].map(async ([side, file]) => {
      const bvh = parseBvh(await readFile(join(folder, file), 'utf8'), file)
      // BVH includes End Sites without channels; only actual moving bones are in the flattened skin.
      if (!bvh.bones.every(bone => rig.has(bone.name))) throw Error('Voxell BVH and flattened skin do not match: '+file)
      const { root, poses } = convertTake(bvh, math, hips)
      const duration = root.at(-1)[0]
      const finalYaw = root.at(-1)[4]
      if (Math.abs(finalYaw - side*Math.PI) > 10*degrees
        || (stationary ? Math.hypot(root.at(-1)[1], root.at(-1)[3]) > .05 : Math.max(...root.map(row => row[3])) < .1)) {
        throw Error('Unexpected root motion in Voxell: '+file+' / '+(finalYaw/degrees).toFixed(1)+'°')
      }
      const cue = root.find(row => side * row[4] >= 10*degrees)?.[0] ?? 0
      const endTurn = root.find(row => side * row[4] >= 145*degrees)?.[0] ?? duration
      const key = 'voxell-'+gait+'-'+side+'.bin'
      files.set(key, Buffer.from(poses.buffer))
      return {
        bones: bvh.bones.map(bone => bone.name), rate: bvh.rate,
        clip: { side, name: file.split('/').at(-1), root, pose: '/assets/'+key,
          start: 0, end: duration, duration, cue, focusDuration: endTurn-cue },
      }
    }))
    const [{ bones, rate }] = pair
    if (pair[1].rate !== rate || pair[1].bones.join() !== bones.join()) throw Error('Voxell turn pair uses mismatched BVH rigs')
    return {
      id: 'voxell-'+gait, label: 'Voxell · '+label, gait, rig: 'voxell', model: '/assets/voxell-body.glb', bones, rate,
      rootKind: stationary ? 'stationary' : 'mocap',
      clips: pair.map(({ clip }) => clip),
      credit: 'Voxell Motion Matching · ' + (stationary ? 'source FBX' : 'original BVH') + ', XZ trajectory and yaw from the hips',
    }
  }))
}
