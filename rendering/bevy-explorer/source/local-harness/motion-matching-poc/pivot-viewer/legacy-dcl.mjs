import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { advance, JOG_SPEED, SPRINT_SPEED, WALK_SPEED, wrapAngle } from '../arcade/controller.ts'

function trajectory(duration, speed, side, mode, timing) {
  const dt = 1 / 60
  const motion = { speed, directionX: 0, directionZ: 1, vx: 0, vz: speed, yaw: 0 }
  const root = [[0, 0, 0, 0, 0]]
  let x = 0, z = 0, yaw = 0
  for (let frame = 1; frame <= Math.round(duration / dt); frame++) {
    advance(motion, { x: 0, z: -1, speed }, dt, side, mode, timing)
    x += motion.vx * dt
    z += motion.vz * dt
    yaw += wrapAngle(motion.yaw - yaw)
    root.push([frame * dt, x, 0, z, yaw])
  }
  return root
}

export async function legacyDcl(local, files) {
  const folder = join(local, 'arcade-contact')
  const [line] = (await readFile(join(folder, 'src/turn-data.ts'), 'utf8')).split(/\r?\n/)
  const data = JSON.parse(line.slice('export default '.length, -' as const'.length))
  const speeds = { Walk: WALK_SPEED, Jog: JOG_SPEED, Run: SPRINT_SPEED }
  const presets = [
    ['Walk', 'flow', data.flows.Walk],
    ['Jog', 'flow', data.flows.Jog],
    ['Jog', 'quick', data.turns.Jog[180]],
    ['Run', 'flow', data.flows.Run],
    ['Run', 'quick', data.turns.Run[180]],
  ]
  return presets.map(([label, mode, turns]) => {
    const gait = label.toLowerCase()
    const clips = turns.map(({src, side, duration}) => {
      const file = 'legacy-' + basename(src)
      files.set(file, join(folder, src))
      return { side, name: basename(src), pose: '/assets/' + file, duration,
        root: trajectory(duration, speeds[label], side, mode, data.flowTiming[label]) }
    })
    return { id: 'dcl-' + gait + '-' + mode, label: 'DCL · ' + (label === 'Run' ? 'Sprint' : label) +
      (mode === 'quick' ? ' · early quick turn' : ' · early turn with braking'),
      gait, rootKind: 'synthetic', rig: 'dcl', model: '/assets/dcl-body.glb', jog: '/assets/jog.glb', clips }
  })
}
