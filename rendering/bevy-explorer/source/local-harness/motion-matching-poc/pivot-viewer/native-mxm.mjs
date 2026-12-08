import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { drawSourceSkeleton } from './native-100style.mjs'

const rad = Math.PI / 180
const parentByBone = {
  Hips: null, Spine: 'Hips', Neck: 'Spine', Head: 'Neck',
  ...Object.fromEntries(['Left', 'Right'].flatMap(side => [
    [side + 'UpperLeg', 'Hips'], [side + 'LowerLeg', side + 'UpperLeg'], [side + 'Foot', side + 'LowerLeg'],
    [side + 'Toes', side + 'Foot'], [side + 'Shoulder', 'Spine'], [side + 'UpperArm', side + 'Shoulder'],
    [side + 'LowerArm', side + 'UpperArm'], [side + 'Hand', side + 'LowerArm'],
  ])),
}

function sampleRobotPose(row, traceIndex, p, q) {
  const i = traceIndex * 7
  const [x, y, z, qx, qy, qz, qw] = row.rig.slice(i, i + 7)
  // Unity's +Z forward is preserved with a reflection on X.
  p.set(-x, y, z)
  q.set(qx, -qy, -qz, qw).normalize()
}

function buildSkeleton(names, reference, { Vector3, Quaternion }) {
  const ownBones = Object.keys(parentByBone)
  const byName = new Map()
  const p = new Vector3(), q = new Quaternion()
  for (const [index, name] of ownBones.entries()) {
    const traceIndex = names.indexOf(name)
    if (traceIndex < 0) throw Error('Missing Robot Kyle source bone: '+name)
    sampleRobotPose(reference, traceIndex, p, q)
    const parent = byName.get(parentByBone[name])
    const offset = parent ? p.clone().sub(parent.position).applyQuaternion(parent.orientation.clone().invert()) : new Vector3()
    byName.set(name, { name, index, parent, offset: offset.toArray(), traceIndex, position: p.clone(), orientation: q.clone() })
  }
  return [...byName.values()]
}

function bakeCapture(rows, rate, bones, { Vector3, Quaternion }) {
  const reversal = rows.findIndex(row => row.input.fwd < 0)
  if (reversal < Math.round(.30 * rate)) throw Error('Incomplete MxM reversal input')
  const lead = Math.round(.30 * rate), end = Math.round(1.25 * rate)
  const frames = rows.slice(reversal - lead, reversal + end + 1)
  if (frames.length !== lead + end + 1) throw Error('Incomplete MxM reversal capture')
  const origin = frames[0]
  const up = new Vector3(0, 1, 0), p = new Vector3(), q = new Quaternion()
  const alignInitial = new Quaternion().setFromAxisAngle(up, origin.yaw * rad)
  const alignFrame = new Quaternion()
  const root = []
  const data = new Float32Array(frames.length * bones.length * 7)
  let yaw = 0
  for (const [frame, row] of frames.entries()) {
    const time = frame / rate
    const angle = -(row.yaw - origin.yaw)*rad - yaw
    yaw += Math.atan2(Math.sin(angle), Math.cos(angle))
    const { x, y, z } = row.root
    p.set(origin.root.x - x, y - origin.root.y, z - origin.root.z).applyQuaternion(alignInitial)
    root.push([time, ...p.toArray(), yaw])
    alignFrame.setFromAxisAngle(up, row.yaw * rad)
    for (const [i, bone] of bones.entries()) {
      sampleRobotPose(row, bone.traceIndex, p, q)
      const offset = (frame * bones.length + i) * 7
      p.applyQuaternion(alignFrame).toArray(data, offset)
      q.premultiply(alignFrame).toArray(data, offset + 3)
    }
  }
  const side = Math.sign(yaw)
  const turnEnd = root.find(row => row[4] * side > 165*rad)
  if (!turnEnd || Math.abs(Math.abs(yaw)*180/Math.PI - 180) > 15 || !data.every(Number.isFinite)) {
    throw Error('MxM capture is not a complete 180° reversal')
  }
  const cue = lead / rate, duration = root.at(-1)[0]
  return { data, clip: { side, start: 0, end: duration, duration, cue, focusDuration: turnEnd[0]-cue, root } }
}

export async function nativeMxm(local, files, math) {
  const folder = join(local, 'night-mxm/horizontal')
  const results = []
  for (const gait of ['jog', 'run']) {
    const take = 'turn180-full-'+gait+'-W__fps60'
    const [header, ...rows] = (await readFile(join(folder, take+'.jsonl'), 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
    const frames = rows.filter(row => row.type === 'frame')
    if (header.type !== 'header' || frames.some(row => row.rig.length !== header.bones.length * 7)) {
      throw Error('Invalid MxM recording: '+take)
    }
    const bones = buildSkeleton(header.bones, frames[0], math)
    const { data, clip } = bakeCapture(frames, header.fps, bones, math)
    const id = 'mxm-native-'+gait
    files.set(id+'.glb', drawSourceSkeleton(bones, math))
    files.set(id+'.bin', Buffer.from(data.buffer))
    results.push({
      id, label: 'MxM · '+(gait === 'jog' ? 'Jog' : 'Run')+' · Robot Kyle skeleton capture',
      gait, rig: 'mxm', model: '/assets/'+id+'.glb', bones: bones.map(({ name }) => name), rate: header.fps,
      rootKind: 'recorded', credit: 'MxM Unity Demo · Robot Kyle · measured global bone transforms and root',
      clips: [{ ...clip, pose: '/assets/'+id+'.bin', name: take+' · W→S' }],
    })
  }
  return results
}
