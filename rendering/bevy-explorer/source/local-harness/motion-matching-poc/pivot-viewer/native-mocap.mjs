import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rate = 60
const turnFrames = [18, 30, 42, 54, 66, 78]
const distance = (a, b) => Math.hypot(b[1] - a[1], b[3] - a[3])
const speed = (track, a, b) => distance(track[a], track[b]) * rate / (b - a)

function pickReversals(track, ranges) {
  const best = new Map()
  for (const [first, end, gaitHint, mirrored] of ranges) {
    for (let begin = first + 12; begin + 30 < end; begin += 2) {
      const incoming = speed(track, begin - 12, begin)
      if (incoming < .65) continue
      const gait = gaitHint === 'walk' || incoming < 2 ? 'walk' : incoming < 4.2 ? 'jog' : 'run'
      for (const ticks of turnFrames) {
        const finish = begin + ticks
        if (finish + 12 >= end) break
        const angularChange = track[finish][4] - track[begin][4]
        const degrees = Math.abs(angularChange) * 180 / Math.PI
        if (degrees < 150 || degrees > 210) continue
        const a = track[begin - 12], b = track[begin], c = track[finish], d = track[finish + 12]
        const outgoing = speed(track, finish, finish + 12)
        if (outgoing < .65 || outgoing / incoming < .45 || outgoing / incoming > 2.2) continue
        const opposite = ((c[1]-d[1])*(b[1]-a[1]) + (c[3]-d[3])*(b[3]-a[3])) / (distance(a,b)*distance(c,d))
        if (opposite < .76) continue
        if ((b[1]-a[1])*Math.sin(b[4]) + (b[3]-a[3])*Math.cos(b[4]) < distance(a,b)*.65) continue
        const side = Math.sign(angularChange)
        const totalTurn = Math.abs(d[4] - a[4]) * 180 / Math.PI
        if (totalTurn < 145 || totalTurn > 215) continue
        const score = Math.abs(degrees - 180) + .4 * Math.abs(totalTurn - 180) + 60 * (1 - opposite) +
          Math.abs(Math.log(incoming / outgoing)) * 12 + ticks * .06
        const key = gait + '/' + side
        if (score < (best.get(key)?.score ?? Infinity)) best.set(key, { side, begin, finish, score, mirrored })
      }
    }
  }
  return best
}

function publishBank(files, config, track, ranges, samplePose) {
  const { id, label, model, bones } = config
  const best = pickReversals(track, ranges)
  files.set(id + '.glb', model)
  return ['walk', 'jog', 'run'].flatMap(gait => {
    const clips = [1, -1].map(side => best.get(gait + '/' + side)).filter(Boolean).map(({ side, begin, finish, mirrored }) => {
      const first = begin - 12, last = finish + 12
      const count = last - first + 1
      const data = new Float32Array(count * bones.length * 7)
      const root = track.slice(first, last + 1).map((row, i) => [i / rate, ...row.slice(1)])
      for (let i = 0; i < count; i++) samplePose(first + i, data, i * bones.length * 7)
      const file = id + '-' + gait + '-' + side + '.bin'
      files.set(file, Buffer.from(data.buffer))
      return { side, name: label + ' · frames ' + first + '–' + last + (mirrored ? ' · mirrored in the source database' : ''), pose: '/assets/' + file,
        start: 0, end: (count - 1) / rate, cue: 12 / rate, focusDuration: (finish - begin) / rate, root }
    })
    if (!clips.length) return []
    return [{ id: id + '-' + gait, label: label + ' · ' + {walk:'Walk',jog:'Jog',run:'Run'}[gait],
      model: '/assets/' + id + '.glb', rig: id, bones, rate, gait, rootKind: 'mocap', clips }]
  })
}

async function simple(local, files, { Quaternion, Vector3 }) {
  const folder = join(local, 'simple-port-build')
  const [db, skin] = await Promise.all(['simple.db', 'simple-skin-bind.ts'].map(name => readFile(join(folder, name))))
  const frames = db.readInt32LE(4), joints = db.readInt32LE(8)
  const clipsAt = 356 + joints * 28
  const rootAt = clipsAt + frames * (4 + 1 + 27 * 4)
  const hipsAt = rootAt + 3 * frames * 8
  const rotationsAt = hipsAt + frames * 24
  if (db.length !== rotationsAt + frames * joints * 32) throw Error('Unsupported Simple database layout')
  const parents = Array.from({length: joints}, (_, i) => db.readInt32LE(356 + i * 28))
  const offsets = parents.map((_, i) => new Vector3(...[0, 1, 2].map(j => db.readDoubleLE(360 + i * 28 + j * 8) * .01)))
  const links = JSON.parse(skin.toString().trim().slice('export default '.length))
  const ranges = [], track = []
  let x = 0, z = 0, yaw = 0, first = 0
  for (let frame = 0; frame < frames; frame++) {
    if (frame && db.readInt32LE(clipsAt + frame * 4) !== db.readInt32LE(clipsAt + (frame - 1) * 4)) {
      ranges.push([first, frame])
      first = frame
      x = z = yaw = 0
    }
    track.push([frame / rate, x, 0, z, yaw])
    const dx = db.readDoubleLE(rootAt + frame * 8) * .01
    const dz = db.readDoubleLE(rootAt + (frames + frame) * 8) * .01
    x += dx * Math.cos(yaw) + dz * Math.sin(yaw)
    z += dz * Math.cos(yaw) - dx * Math.sin(yaw)
    yaw += db.readDoubleLE(rootAt + (2 * frames + frame) * 8)
  }
  ranges.push([first, frames])
  const positions = parents.map(() => new Vector3()), rotations = parents.map(() => new Quaternion())
  return publishBank(files, {id:'simple-native', label:'Simple Motion Matching', model:join(folder, 'Simple.glb'),
    bones:links.map(link => link.name)}, track, ranges, (frame, pose, start) => {
    parents.forEach((parent, i) => {
      const q = rotationsAt + (frame * joints + i) * 32
      rotations[i].set(...[0, 1, 2, 3].map(j => db.readDoubleLE(q + j * 8))).normalize()
      if (parent < 0) {
        const h = hipsAt + frame * 24
        positions[i].set(...[0, 1, 2].map(j => db.readDoubleLE(h + j * 8) * .01))
        positions[i].y -= db.readDoubleLE(24) * .01
      } else {
        positions[i].copy(offsets[i]).applyQuaternion(rotations[parent]).add(positions[parent])
        rotations[i].premultiply(rotations[parent])
      }
    })
    links.forEach(({parent}, i) => {
      positions[parent].toArray(pose, start + i * 7)
      rotations[parent].toArray(pose, start + i * 7 + 3)
    })
  })
}

async function holden(local, files, { Quaternion, Vector3 }) {
  const db = await readFile(join(local, 'holden-upstream/resources/database.bin'))
  const frames = db.readUInt32LE(0), joints = db.readUInt32LE(4)
  const positionAt = 8, rotationAt = 24 + 24 * frames * joints
  const parentsAt = rotationAt + 16 * frames * joints + 8 + 12 * frames * joints
  if (db.readUInt32LE(parentsAt) !== joints) throw Error('Unsupported Holden database layout')
  const parents = Array.from({length: joints}, (_, i) => db.readInt32LE(parentsAt + 4 + i * 4))
  const rangesAt = parentsAt + 4 + joints * 4
  const count = db.readUInt32LE(rangesAt)
  const ranges = Array.from({length:count - 2}, (_, i) => i + 2).map(i => [db.readInt32LE(rangesAt + 4 + i * 4),
    db.readInt32LE(rangesAt + 8 + (count + i) * 4), i < 4 ? 'run' : 'walk', i % 2 !== 0])
  const readPosition = (frame, joint, p) => {
    const offset = positionAt + (frame * joints + joint) * 12
    return p.set(db.readFloatLE(offset), db.readFloatLE(offset + 4), db.readFloatLE(offset + 8))
  }
  const readRotation = (frame, joint, q) => {
    const offset = rotationAt + (frame * joints + joint) * 16
    return q.set(db.readFloatLE(offset + 4), db.readFloatLE(offset + 8), db.readFloatLE(offset + 12), db.readFloatLE(offset)).normalize()
  }
  const position = new Vector3(), rotation = new Quaternion(), facing = new Vector3()
  let yaw = 0
  const track = Array.from({length:frames}, (_, frame) => {
    facing.set(0, 0, 1).applyQuaternion(readRotation(frame, 0, rotation))
    const angle = Math.atan2(facing.x, facing.z) - yaw
    yaw += Math.atan2(Math.sin(angle), Math.cos(angle))
    readPosition(frame, 0, position)
    return [frame / rate, position.x, position.y, position.z, yaw]
  })
  // Holden.glb stores the inverse binds and the animated joints in component space.
  const positions = parents.map(() => new Vector3()), rotations = parents.map(() => new Quaternion())
  return publishBank(files, {id:'holden-native', label:'Holden Classic', model:join(local, 'holden-port-build/Holden.glb'),
    bones:Array.from({length:joints}, (_, i) => 'Joint_' + String(i).padStart(2, '0'))}, track, ranges, (frame, pose, start) => {
    pose.set([0, 0, 0, 0, 0, 0, 1], start)
    for (let i = 1; i < joints; i++) {
      const parent = parents[i]
      readPosition(frame, i, positions[i]).applyQuaternion(rotations[parent]).add(positions[parent])
      readRotation(frame, i, rotations[i]).premultiply(rotations[parent])
      positions[i].toArray(pose, start + i * 7)
      rotations[i].toArray(pose, start + i * 7 + 3)
    }
  })
}

export async function nativeMocap(local, files, math) {
  return (await Promise.all([simple(local, files, math), holden(local, files, math)])).flat()
}
