import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {eligibleChooserRows} from '../../references/gasp-mover/pose-chooser.ts'
import {gaspGroundAnimationFeatures, gaspGroundChooserContext} from '../../references/gasp-mover/pose-state.ts'

const [manifestPath] = process.argv.slice(2)
assert(manifestPath, 'Pass the prepared stock GASP live bank manifest')
const {chooser} = JSON.parse(await readFile(manifestPath, 'utf8'))
const table = chooser.tables.find(({path}) => path.endsWith(':Idle Breaks'))
assert(table, 'Missing the stock Idle Breaks chooser')

const radians = Math.PI / 180
const standingFidgets = [1, 2, 3, 4, 5, 6, 7, 8]
const middleFidgets = standingFidgets.slice(1, -1)
const cases = [
  {rootFacing: 0, target: 0, yaw: 0, candidates: standingFidgets},
  {rootFacing: 20, target: -25, yaw: -45, candidates: [1, ...middleFidgets]},
  {rootFacing: 160, target: -155, yaw: 45, candidates: [...middleFidgets, 8]},
  {rootFacing: 0, target: -10, yaw: -10, candidates: standingFidgets},
  {rootFacing: 0, target: 10, yaw: 10, candidates: standingFidgets},
]
for (const {rootFacing, target, yaw, candidates} of cases) {
  const features = gaspGroundAnimationFeatures({velocityX: 0, velocityZ: 0, gait: 0,
    offsetRootYaw: (rootFacing - 90) * radians, aimYaw: target * radians,
    trajectoryAt: () => [0, 0, 0, 0, 0, 0, 1, 0], dt: 1 / 60}, 0)
  const context = gaspGroundChooserContext('Idle Break', features)
  assert(Math.abs(context['AO.X'] - yaw) < 1e-10, `Expected ${yaw}° aim offset from the native visual root`)
  const rows = eligibleChooserRows(table, context)
  const clips = rows.map(row => Number(table.rows[row].path.split('_v').at(-1)))
  assert.deepEqual(clips, candidates, `Unexpected eligible standing idle clips at ${yaw}°`)
}
console.log(`Matched stock idle-break eligibility at ${cases.length} aim angles`)
