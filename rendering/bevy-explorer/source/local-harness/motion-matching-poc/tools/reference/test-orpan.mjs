import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { native } from '../../.local/orpan-port/native.mjs'
import { lateralReversals } from './lateral-reversals.mjs'

const local = resolve(import.meta.dirname,'../../.local')
const folder = resolve(local,'orpan-port')
const scenarioFolder = process.argv[2]
assert(scenarioFolder,'Pass the LOCOMOTION scenarios-anim-h directory')
const packed = await build({entryPoints:[resolve(local,'references-scene/src/orpan.ts')],
  bundle:true,format:'esm',write:false})
const {orpanPlayer} = await import('data:text/javascript;base64,'+Buffer.from(packed.outputFiles[0].contents).toString('base64'))
const meta = JSON.parse(await readFile(resolve(folder,'meta.json')))
const port = orpanPlayer(meta,await readFile(resolve(folder,'database.bin')))
const files = (await readdir(scenarioFolder)).filter(f=>f.endsWith('__fps60.json'))
const scenarios = await Promise.all(files.map(async f=>JSON.parse(await readFile(resolve(scenarioFolder,f)))))
scenarios.push(...lateralReversals,JSON.parse(await readFile(new URL('./carousel-circle-keys.json',import.meta.url))))
scenarios.push(JSON.parse(await readFile(new URL('./orpan-turn-in-place.json',import.meta.url),'utf8')))
for (const scenario of scenarios) {
  const ref = native()
  port.reset()
  const rows = []
  let maxPoseError=0, switches=0
  let inputIndex=0
  for (let tick=-Math.round(scenario.settle*60); tick<Math.round(scenario.duration*60); tick++) {
    while (inputIndex+1<scenario.events.length && scenario.events[inputIndex+1].t <= tick/60+1e-7) inputIndex++
    const input=tick<0 ? {} : scenario.events[inputIndex]
    const x=input.right||0, z=-(input.fwd||0)
    ref.setInput(x,z,Boolean(input.sprint),input.turn)
    ref.sim(1/60)
    port.step(x,z,Boolean(input.sprint),input.turn)
    const {S,R}=ref
    assert(Math.abs(port.state[5]-R.cf-R.ph)<.001,'Mismatched frame '+scenario.id+' at '+tick)
    assert.equal(port.state[6],R.sw)
    for (let i=0;i<R.disp.length;i++) maxPoseError=Math.max(maxPoseError,Math.abs(port.state[i+7]-R.disp[i]))
    if (tick>=0) rows.push({tick,frame:R.cf+R.ph,take:S.ci[R.cf],yaw:(S.th[R.cf]+R.yaw)-Math.PI,
      position:[R.disp[0],R.disp[2]],toes:[R.disp[17*3+1],R.disp[21*3+1]],switches:R.sw})
    switches=R.sw
  }
  assert.equal(maxPoseError,0,scenario.id+' skeleton delta')
  if (scenario.id==='orpan-turn-in-place') {
    let sweep=0
    for (let i=91;i<rows.length;i++) {
      const angle=rows[i].yaw-rows[i-1].yaw
      sweep+=Math.atan2(Math.sin(angle),Math.cos(angle))
    }
    assert(Math.abs(sweep*180/Math.PI)>320,'Turn input did not produce a full rotation')
  }
  assert(switches>0,scenario.id+' never selected a new frame')
  await writeFile(resolve(folder,scenario.id+'.json'),JSON.stringify(rows))
  console.log(scenario.id,rows.length,'frames',switches,'selections',maxPoseError,'m')
}
