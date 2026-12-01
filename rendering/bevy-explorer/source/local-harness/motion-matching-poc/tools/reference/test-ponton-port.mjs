import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname,'../..')
const output = await build({entryPoints:[resolve(root,'references/ponton.ts')], write:false,
  bundle:true, format:'esm', platform:'node', logLevel:'error'})
const mod = await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const files = await Promise.all(['mmpose','mmfeatures','mmskeleton'].map(ext =>
  readFile(resolve(root,'.local/ponton-port-data/JLData.'+ext))))
const player = mod.pontonPlayer(mod.pontonDatabase(...files))
for (let i=0; i<60; i++) player.step(0,0)
const native = JSON.parse(await readFile(process.argv[2]??resolve(root,'.local/ponton-default/trace.json'),'utf8')).frames
let maxError = 0, maxAnimationRootError = 0, travelMatches = 0, poseMatches = 0, firstDifference = -1
const poses = []
for (let i=0; i<native.length; i++) {
  const expected = native[i]
  // Unity's recorded input is sampled before the first simulation tick applies it.
  const applied = native[i-1]
  if (applied) player.step(applied.right,applied.fwd)
  const [x,z,, , , match] = player.state
  const error = Math.hypot(x-expected.simulation.x,z-expected.simulation.z)
  maxError = Math.max(maxError,error)
  maxAnimationRootError = Math.max(maxAnimationRootError,
    Math.hypot(player.state[7]-expected.avatar.x,player.state[9]-expected.avatar.z))
  if (error < .005) travelMatches++
  if (match === expected.pose) poseMatches++
  else if (firstDifference < 0) firstDifference = i
  if (i%20===0) poses.push([i,expected.pose,match])
}
console.log(JSON.stringify({ticks:native.length,travelMatches,maxError,maxAnimationRootError,poseMatches,firstDifference,poses}))
assert(maxError<.025, 'Simulation path failed parity')
assert.equal(poseMatches, native.length, 'Selected pose sequence differs from Unity')
player.settings.speed=1.25
player.reset()
for(let i=0;i<180;i++) player.step(0,1)
assert(Math.abs(player.state[4]-1.25)<.01,'Max speed must reach the spring controller')
