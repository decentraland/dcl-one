import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

// D held to full speed, then A, then release. Shared by the native and SDK runners.
export const lateralReversals = ['walk', 'jog', 'sprint'].map(gait => {
  const side = (t, right) => ({ t, fwd: 0, right, walk: gait === 'walk' && !!right, sprint: gait === 'sprint' && !!right })
  return { format: 1, id: 'side-' + gait, fps: 60, camera_yaw: 0, settle: 1, duration: 4,
    events: [side(0, 1), side(1.5, -1), side(3, 0)] }
})
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  console.log(JSON.stringify(lateralReversals))
