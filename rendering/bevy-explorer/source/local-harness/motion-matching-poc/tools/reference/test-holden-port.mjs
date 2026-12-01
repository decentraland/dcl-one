import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir=resolve(process.argv[2]??resolve(import.meta.dirname,'../../.local/holden-port-build'))
const source=resolve(dir,'../holden-upstream')
const create=(await import(pathToFileURL(resolve(dir,'holden-core.mjs')).href)).default
const core=await create()
core.FS.mkdir('/resources')
const events=[[0,0,0],[0,1,0],[0,-1,0],[0,0,0],[1,0,1],[-1,0,1],[0,-1,1],[1,0,0],[0,1,0],[0,0,0]]
  .flatMap(([x,z,walk])=>Array.from({length:90},()=>[x,z,walk,0,0]))
const report=[]
for (const learned of [0,1]) {
  const files=learned ? ['decompressor.bin','stepper.bin','projector.bin'] : ['database.bin']
  for (const file of files)
    core.FS.writeFile('/resources/'+file,await readFile(resolve(source,'resources',file)),{canOwn:true})
  const native=spawnSync(resolve(dir,'holden-port.exe'),[],{cwd:source,encoding:'utf8',windowsHide:true,
    input:learned+'\n'+events.map(event=>event.join(' ')).join('\n')+'\n', maxBuffer:4*1024*1024})
  assert.equal(native.status,0,native.stderr)
  core._set_learned(learned)
  assert.equal(core._initialize(),1)
  for(const file of files) core.FS.unlink('/resources/'+file)
  const state=core.HEAPF32.subarray(core._state()/4,core._state()/4+76)
  const rows=native.stdout.trim().split(/\r?\n/).map(line=>line.trim().split(/ +/).map(Number))
    .filter(row=>row.length===state.length && Number.isFinite(row[0]))
  assert.equal(rows.length,events.length)
  let maxError=0, maxRoot=0, matches=0
  for (let i=0;i<events.length;i++) {
    core._step(...events[i])
    if (state[5]===rows[i][5]) matches++
    maxRoot=Math.max(maxRoot,Math.hypot(state[0]-rows[i][0],state[1]-rows[i][1]))
    for (let j=7;j<state.length;j++) maxError=Math.max(maxError,Math.abs(state[j]-rows[i][j]))
  }
  assert.equal(matches,events.length)
  assert(maxRoot<.015 && maxError<.02,JSON.stringify({maxRoot,maxError}))
  report.push({mode:learned?'Learned':'Classic',ticks:events.length,databaseFrameMatches:matches,
    maxRootErrorM:maxRoot,maxBoneAxisErrorM:maxError})
  function forward(speed) {
    core._set_option(2,speed)
    core._reset(0)
    for (let i=0;i<180;i++) core._step(0,1,0,0,0)
    return Math.hypot(state[3],state[4])
  }
  assert(forward(4)>forward(2)*1.5,'Run forward speed must reach the simulation')
  core._set_option(2,4)
}
console.log(JSON.stringify(report))
await writeFile(resolve(dir,'parity.json'),JSON.stringify(report,null,2)+'\n')
