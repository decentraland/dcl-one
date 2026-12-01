import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = resolve(import.meta.dirname, '../../.local/simple-port-build')
const createSimple = (await import(pathToFileURL(resolve(dir,'simple-core.mjs')).href)).default
const core = await createSimple()
core.FS.writeFile('/simple.db',await readFile(resolve(dir,'simple.db')),{canOwn:true})
assert.equal(core._initialize(),1)
core.FS.unlink('/simple.db')
const state = core.HEAPF32.subarray(core._state()/4, core._state()/4+121)

const phases = [
  [60,0,0,0], [90,1,0,0], [90,-1,0,0], [60,0,0,0],
  [90,1,0,.55], [90,-1,0,.55], [60,0,0,0], [90,1,0,1], [90,-1,0,1],
]
const events = phases.flatMap(([n,x,z,run]) => Array.from({length:n},() => [x,z,run,0,.60]))
events.push(...[[0,1],[1,0],[0,-1],[-1,0],[0,1],[0,0]].flatMap(([x,z]) =>
  Array.from({length:60},(_,i)=>[x,z,1,0,.60+i/180])))
const result = spawnSync(resolve(dir,'simple-port.exe'),[],{cwd:dir,encoding:'utf8',
  input:events.map(i=>i.join(' ')).join('\n')+'\n',maxBuffer:6*1024*1024,windowsHide:true})
assert.equal(result.status,0,result.stderr)
const native = result.stdout.trim().split(/\r?\n/).map(line=>line.trim().split(/ +/).map(Number))
assert.equal(native.length,events.length)
let max = 0
for (let i=0;i<events.length;i++) {
  core._step(...events[i])
  assert.equal(state[5],native[i][5], 'database frame at tick '+i)
  assert.equal(state[6],native[i][6], 'transition count at tick '+i)
  for (let j=0;j<state.length;j++) max = Math.max(max,Math.abs(state[j]-native[i][j]))
}
assert(max<.05, 'root and bones differ by '+max+' simulation units')
const report = {ticks:events.length, databaseFrameMatches:events.length, maxRootOrBoneErrorCm:max}
const reference = process.argv[2]
if (reference) {
  const sampled = (await readFile(reference, 'utf8')).trim().split(/\r?\n/).slice(1, 721)
    .map(line => line.trim().split(/ +/).map(Number))
  assert.equal(sampled.length, 720)
  let nativeFrames = 0
  let nativePoseError = 0
  for (const [i, pose] of sampled.entries()) {
    assert.equal(pose[2],native[i][5], 'unmodified player database selection at tick '+i)
    nativeFrames++
    for (let bone=0; bone<38; bone++) for (let axis=0; axis<3; axis++) {
      nativePoseError = Math.max(nativePoseError,
        Math.abs(pose[6+bone*12+axis*4+3] - native[i][7+bone*3+axis]))
    }
  }
  assert(nativePoseError<.05)
  Object.assign(report, {originalAppFrameMatches: nativeFrames, originalAppMaxBoneAxisErrorCm: nativePoseError})
}
console.log(JSON.stringify(report))
function forecast(walkSpeed) {
  core._set_option(0,walkSpeed)
  core._reset(0)
  for (let i=0;i<60;i++) core._step(0,1,0,0,0)
  const p=core._debug_path()/4
  return Math.hypot(core.HEAPF32[p+4],core.HEAPF32[p+5])
}
assert(forecast(200)>forecast(50)*2,'Walk speed must change the searched trajectory')
await writeFile(resolve(dir,'parity.json'),JSON.stringify(report,null,2)+'\n')
