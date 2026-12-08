import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

// Contiguous windows in the source Unity locomotion database identified by
// forward velocity before/after, a speed minimum, and an approximately 180° yaw change.
// The reverse direction exists in the source database's mirrored ranges.
const takes = [
  { gait: 'walk', entry: '0,82', left: [39700, 39787, 39736], right: [25822, 25909, 25858] },
  { gait: 'walk', entry: '1,90', left: [19532, 19623, 19581], right: [6941, 7032, 6990] },
  { gait: 'jog', entry: '3,12', left: [14879, 14974, 14912], right: [2288, 2383, 2321] },
  { gait: 'jog', entry: '2,75', left: [15838, 15933, 15874], right: [3247, 3342, 3283] },
  { gait: 'jog', entry: '2,87', left: [1951, 2046, 1992], right: [14542, 14637, 14583] },
]

const wrap = radians => Math.atan2(Math.sin(radians), Math.cos(radians))

async function slice(file, offset, length) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await file.read(buffer, 0, length, offset)
  if (bytesRead !== length) throw Error('Truncated Carousel locomotion database')
  return buffer
}

function convert(positions, rotations, length, meta, skin, { Vector3, Quaternion }) {
  const { parents, fixedDt } = meta
  const orientation = parents.map(() => new Quaternion())
  const bindLocal = skin.map(b => new Quaternion().fromArray(b.local).normalize())
  const correction = skin.map(b => new Quaternion().fromArray(b.correction).normalize())
  const offsets = skin.map(b => new Vector3().fromArray(b.offset))
  const skinPosition = skin.map(() => new Vector3())
  const skinRotation = skin.map(() => new Quaternion())
  const animated = skin.map((bone, index) => bone.source >= 0 ? index : -1).filter(index => index !== -1)
  const shinAndThigh = ['LeftLeg', 'LeftFoot'].map(name => meta.names.indexOf(name))
  const hips = meta.names.indexOf('Hips')
  const strideScale = shinAndThigh.reduce((sum, bone) => sum + offsets[skin.findIndex(b => b.source === bone)].length(), 0)
    / shinAndThigh.reduce((sum, bone) => sum + Math.hypot(...meta.rest.slice(bone * 3, bone * 3 + 3)), 0)
  const root = []
  const poses = new Float32Array(length * animated.length * 7)
  const turnAround = new Quaternion(0, 1, 0, 0)
  const q = new Quaternion()
  let startX, startZ, heading, yaw = 0
  for (let frame = 0; frame < length; frame++) {
    const base = frame * parents.length
    // Match MMDatabaseBinaryLoader.cs: positions are reflected into Unity, quaternions are WXYZ.
    const x = -positions.readFloatLE(base * 12)
    const z = positions.readFloatLE(base * 12 + 8)
    for (const [bone, parent] of parents.entries()) {
      const start = (base + bone) * 16
      const w = -rotations.readFloatLE(start)
      const x = -rotations.readFloatLE(start + 4)
      const y = -rotations.readFloatLE(start + 8)
      const z = -rotations.readFloatLE(start + 12)
      if (parent < 0) {
        const facing = Math.atan2(2 * (w*y + x*z), 1 - 2 * (x*x + y*y))
        if (frame === 0) {
          startX = -positions.readFloatLE(base * 12)
          startZ = positions.readFloatLE(base * 12 + 8)
          heading = facing
        }
        yaw += wrap(heading - facing - yaw)
        orientation[bone].identity()
      } else {
        // The Ch24 bind correction expects the local source axes from the Unity
        // pose exporter. Limb rotations use the X reflection basis of the rig.
        orientation[bone].set(x, -y, -z, w).normalize().premultiply(orientation[parent])
      }
    }
    const dx = x - startX, dz = z - startZ
    const cos = Math.cos(heading), sin = Math.sin(heading)
    // Convert Unity +Z forward to glTF and rotate to the viewer's +Z forward.
    root.push([frame * fixedDt, -dx*cos + dz*sin, 0, dx*sin + dz*cos, yaw])

    // Ch24's preview skin uses a fixed bind pelvis, while the bank lowers its
    // pelvis during braking. Carry the original vertical motion into the skin.
    const hipsLift = (positions.readFloatLE((base + hips) * 12 + 4) - meta.rest[hips * 3 + 1]) * strideScale
    for (const [i, bone] of skin.entries()) {
      const { source, parent } = bone
      if (parent >= 0) skinPosition[i].copy(offsets[i]).applyQuaternion(skinRotation[parent]).add(skinPosition[parent])
      if (source === hips) skinPosition[i].y += hipsLift
      if (source >= 0) skinRotation[i].copy(orientation[source]).multiply(correction[i])
      else if (parent >= 0) skinRotation[i].copy(skinRotation[parent]).multiply(bindLocal[i])
      else skinRotation[i].copy(bindLocal[i])
    }
    for (const [i, index] of animated.entries()) {
      const p = skinPosition[index], r = skinRotation[index]
      const offset = (frame * animated.length + i) * 7
      poses.set([-p.x, p.y, p.z], offset)
      q.set(-r.x, -r.y, r.z, r.w).premultiply(turnAround).normalize().toArray(poses, offset + 3)
    }
  }
  return { root, poses }
}

export async function nativeCarousel(local, files, math) {
  const data = join(local, 'carousel-data')
  const [meta, skin] = await Promise.all(['meta.json', 'ch24-bind.json'].map(async name =>
    JSON.parse(await readFile(join(data, name), 'utf8'))))
  const model = join(data, 'ch24.glb')
  const raw = await open(join(local, 'carousel-native/Assets/Resources/loco_database.bin.txt'))
  const bones = skin.filter(b => b.source >= 0).map(b => b.name)
  try {
    const headers = await slice(raw, 0, 8)
    const frames = headers.readInt32LE(0), jointCount = headers.readInt32LE(4)
    if (frames !== meta.frames || jointCount !== meta.parents.length || meta.parents[0] !== -1) {
      throw Error('Carousel locomotion database and Ch24 rig metadata do not match')
    }
    const posStride = jointCount * 12, rotStride = jointCount * 16
    // Binary sections: positions, velocities, rotations. Each has an 8-byte header.
    const rotationStart = 24 + 2 * frames * posStride
    files.set('carousel-body.glb', model)
    const results = []
    for (const [index, { gait, entry, left, right }] of takes.entries()) {
      const clips = []
      for (const [side, [first, last, plant]] of [[1, left], [-1, right]]) {
        if (!meta.start.some((start, range) => start <= first && last < meta.stop[range])) {
          throw Error('Carousel turn would cross database ranges')
        }
        const length = last - first + 1
        const [positions, rotations] = await Promise.all([
          slice(raw, 8 + first * posStride, length * posStride),
          slice(raw, rotationStart + first * rotStride, length * rotStride),
        ])
        const { root, poses } = convert(positions, rotations, length, meta, skin, math)
        const duration = root.at(-1)[0]
        if (Math.abs(root.at(-1)[4] - side*Math.PI) > .2 || !poses.every(Number.isFinite)) {
          throw Error('Carousel 180° turn data is invalid: frames '+first+'–'+last)
        }
        const cue = root.find(row => side * row[4] >= Math.PI/18)?.[0]
        if (!Number.isFinite(cue)) throw Error('Carousel turn cue not found')
        const key = 'carousel-'+index+'-'+side+'.bin'
        files.set(key, Buffer.from(poses.buffer))
        clips.push({ side, name: 'Unity locomotion DB · '+first+'–'+last, root, pose: '/assets/'+key,
          start: 0, end: duration, duration, cue, focusDuration: duration - cue,
          plant: (plant - first)*meta.fixedDt })
      }
      results.push({
        id: 'carousel-'+gait+'-'+index, label: 'CarouselDancing · '+(gait === 'walk' ? 'Walk' : 'Jog')+' · '+entry.replace(',', '.')+' m/s',
        gait, rig: 'carousel', rootKind: 'mocap', model: '/assets/carousel-body.glb', bones, rate: 1 / meta.fixedDt,
        clips, credit: 'CarouselDancing · original Unity locomotion DB · Ch24',
      })
    }
    return results
  } finally {
    await raw.close()
  }
}
