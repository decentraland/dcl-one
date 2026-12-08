import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const leftTurn = 'M_Relaxed_Run_Turn_L_180_Rfoot'
const rightTurn = 'M_Relaxed_Run_Turn_R_180_Lfoot'
const tickRate = 60
const gaspTurnPair = /^M_(Neutral|Relaxed)_(Walk|Run|Sprint)_Turn_(?:([LR])_180|180_([LR]))_([LR])foot$/

async function json(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
}

function wrap(angle) {
  return Math.atan2(Math.sin(angle), Math.cos(angle))
}

function curveAt(keys, time) {
  const i = keys.findIndex(key => key[0] >= time)
  if (i < 0) return keys.at(-1)[1]
  if (i === 0) return keys[0][1]
  const [a, b] = [keys[i - 1], keys[i]]
  return a[1] + (b[1] - a[1]) * (time - a[0]) / (b[0] - a[0])
}

function gaspTurnWindow(root) {
  const radians = Math.PI / 180
  const direction = Math.sign(root.at(-1)[4])
  const turning = root.findIndex(frame => direction * frame[4] >= 5 * radians)
  const facingBack = root.findIndex(frame => direction * frame[4] >= 165 * radians)
  const speeds = root.slice(1).map((current, frame) =>
    tickRate * Math.hypot(current[1] - root[frame][1], current[3] - root[frame][3]))
  const approach = speeds.slice(9, 24)
  const entrySpeed = approach.reduce((sum, speed) => sum + speed, 0) / approach.length
  const slowdown = speeds.findIndex((_, frame) => frame >= Math.max(24, turning - 42) && frame < turning &&
    speeds.slice(frame, frame + 4).every(speed => speed < .9 * entrySpeed))
  const cueFrame = slowdown === -1 ? turning : slowdown
  const start = Math.max(0, cueFrame - 20)
  const end = Math.min(root.length - 1, facingBack + 36)
  return {
    start: start / tickRate, end: end / tickRate, cue: (cueFrame - start) / tickRate,
    focusDuration: (facingBack - cueFrame) / tickRate,
  }
}

async function nativeGasp(local, files) {
  const exportDir = join(local, 'night-gasp/export')
  const source = join(local, 'night-gasp/mover-rework')
  const bank = await json(join(source, 'planar-runtime/clips.json'))
  const timing = await json(join(source, 'planar-timing-v5/clip-timing.json'))
  if (bank.rate !== tickRate || bank.encoding || !bank.runtimePoses) throw Error('Expected native 60 Hz float poses from GASP')
  files.set('gasp-body.glb', join(exportDir, 'GaspMannequin.glb'))
  const poses = await open(join(source, 'planar-runtime/clips.bin'))
  const roots = await open(join(source, 'planar-timing-v5/root-tracks.bin'))
  try {
    const groups = new Map()
    for (const row of bank.clips) {
      const match = row.name.match(gaspTurnPair)
      if (!match) continue
      const [, style, gait, directionFirst, angleFirst, foot] = match
      const direction = directionFirst ?? angleFirst
      const side = direction === 'L' ? 1 : -1
      const outerFoot = direction !== foot
      const name = row.name
      const track = timing[row.path]?.rootTrack
      if (!track || track.count !== row.count || track.rate !== tickRate) throw Error('Missing matching GASP pose and root tracks for '+name)
      const stride = bank.bones.length * 28
      const pose = Buffer.alloc(row.count * stride)
      const root = Buffer.alloc(row.count * 28)
      const [poseRead, rootRead] = await Promise.all([
        poses.read(pose, 0, pose.length, row.first * stride),
        roots.read(root, 0, root.length, track.first * 28),
      ])
      if (poseRead.bytesRead !== pose.length || rootRead.bytesRead !== root.length) throw Error('Truncated GASP clip '+name)
      const x0 = root.readFloatLE(0)
      const z0 = root.readFloatLE(4)
      const a0 = -2 * Math.atan2(root.readFloatLE(20), root.readFloatLE(24))
      const cos = Math.cos(a0), sin = Math.sin(a0)
      let yaw = 0
      const rootMotion = Array.from({ length: row.count }, (_, i) => {
        const offset = i * 28
        const x = (root.readFloatLE(offset) - x0) * .01
        const y = root.readFloatLE(offset + 8) * .01
        const z = (root.readFloatLE(offset + 4) - z0) * .01
        const angle = -2 * Math.atan2(root.readFloatLE(offset + 20), root.readFloatLE(offset + 24)) - a0
        yaw += wrap(angle - yaw)
        return [i / tickRate, x * cos - z * sin, y, x * sin + z * cos, yaw]
      })
      if (rootMotion[12][3] <= 0 || rootMotion.at(-1)[3] >= 0 || Math.abs(yaw - side * Math.PI) > .05) {
        throw Error('Expected a moving 180° GASP turn: '+name)
      }
      const legacy = name === leftTurn || name === rightTurn
      const key = 'gasp-' + (legacy ? side : name) + '.bin'
      files.set(key, pose)
      const { contact_l, contact_r } = timing[row.path].curves
      const contacts = rootMotion.map(([time]) => [curveAt(contact_l, time), curveAt(contact_r, time)])
      const id = 'gasp-' + style.toLowerCase() + '-' + gait.toLowerCase() + (outerFoot ? '-outer' : '-inner')
      if (!groups.has(id)) groups.set(id, { style, gait, outerFoot, clips: [] })
      groups.get(id).clips.push({ side, name, pose: '/assets/'+key, duration: (row.count - 1) / tickRate,
        root: rootMotion, contacts })
    }
    const sourceInfo = {
      rig: 'gasp', model: '/assets/gasp-body.glb', bones: bank.bones, rate: tickRate, rootKind: 'mocap',
      credit: 'Epic Games · Game Animation Sample · recorded root trajectory',
    }
    const sources = []
    for (const [id, { style, gait, outerFoot, clips }] of groups) {
      if (clips.length !== 2 || !clips.some(clip => clip.side === 1) || !clips.some(clip => clip.side === -1)) {
        throw Error('Incomplete GASP turn pair: '+id)
      }
      const category = gait === 'Walk' ? 'walk' : gait === 'Run' && style === 'Relaxed' ? 'jog' : 'run'
      const foot = outerFoot ? 'L/Rfoot · R/Lfoot' : 'L/Lfoot · R/Rfoot'
      const label = 'GASP · ' + style + ' ' + gait + ' · ' + foot
      if (id === 'gasp-relaxed-run-outer') {
        sources.push(
          { ...sourceInfo, id: 'gasp-full', gait: category, label: label + ' · full take',
            clips: clips.map(clip => ({ ...clip, start: 0, end: clip.duration, cue: 52 / tickRate })) },
          { ...sourceInfo, id: 'gasp-turn', gait: category, label,
            clips: clips.map(clip => ({ ...clip, start: 36 / tickRate, end: 124 / tickRate, cue: 16 / tickRate })) },
        )
      } else {
        sources.push({ ...sourceInfo, id, gait: category, label,
          clips: clips.map(clip => ({ ...clip, ...gaspTurnWindow(clip.root) })) })
      }
    }
    return sources
  } finally {
    await Promise.all([poses.close(), roots.close()])
  }
}

export async function buildLibrary(local) {
  const study = join(local, 'dcl-pivot-ab')
  const files = new Map([
    ['dcl-body.glb', join(local, 'dcl-retarget-look/DressedBaseMale.glb')],
    ['jog.glb', join(local, 'baseline/stock-clips/Jog.glb')],
  ])
  const replay = await json(join(study, 'brake/jog-w-to-s-60hz.json'))
  const candidates = [
    ['authored', 'DCL · hand-authored in Blender', 'authored-refined', ''],
    ['generated', 'DCL · procedural IK', 'generated', ''],
    ['o3de', 'DCL · O3DE adaptation', 'donor', 'DCL_Pivot_O3DE_'],
    ['100style', 'DCL · 100STYLE adaptation', 'donor', 'DCL_Pivot_100STYLE_'],
  ]
  const dcl = await Promise.all(candidates.map(async ([id, label, directory, prefix]) => {
    const folder = join(study, directory)
    const manifest = await json(join(folder, 'manifest.json'))
    const clips = manifest.clips.filter(clip => clip.file.startsWith(prefix)).map(clip => {
      const key = id+'-'+clip.side+'.glb'
      files.set(key, join(folder, clip.file))
      if (Math.abs(clip.duration - replay.markers.clipEnd) > 1e-5) {
        throw Error('Rebake '+clip.file+' against the current root motion')
      }
      const root = replay.samples.filter(row => row.t <= clip.duration + 1e-6)
        .map(row => [row.t, row.x, 0, row.z, row.yaw * clip.side])
      return { side: clip.side, name: clip.file, pose: '/assets/'+key, duration: clip.duration, entry: clip.entryTime, exit: clip.exitTime, root }
    })
    if (clips.length !== 2 || !clips.some(clip => clip.side === 1) || !clips.some(clip => clip.side === -1)) throw Error('Incomplete turn pair: '+id)
    const credit = id === '100style' ? 'Ian Mason, Sebastian Starke, Taku Komura · CC BY 4.0' : undefined
    return { id, label, rig: 'dcl', model: '/assets/dcl-body.glb', jog: '/assets/jog.glb', speed: replay.speed, clips, credit }
  }))
  const gasp = await nativeGasp(local, files)
  return { files, sources: [...dcl, ...gasp] }
}
