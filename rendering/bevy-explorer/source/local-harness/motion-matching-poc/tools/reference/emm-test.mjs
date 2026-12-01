import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname,'../..')
const built = await build({entryPoints:[resolve(root,'references/emm.ts')],write:false,bundle:true,format:'esm',platform:'node'})
const {emmDatabase,emmPlayer} = await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
const local = resolve(process.argv[4] ?? resolve(root,'.local'))
const read = file=>readFile(resolve(local,'emm-port-data',file))
const meta = JSON.parse(await read('meta.json'))
const player = emmPlayer(emmDatabase(meta,await read('poses.bin'),await read('features.bin')))
const mul = ([x,y,z,w],[a,b,c,d])=>[w*a+x*d+y*c-z*b,w*b-x*c+y*d+z*a,w*c+x*b-y*a+z*d,w*d-x*a-y*b-z*c]
const rotate = (q,v)=>mul(mul(q,[...v,0]),[-q[0],-q[1],-q[2],q[3]]).slice(0,3)
const trace = JSON.parse(await readFile(resolve(root,process.argv[2] ?? '.local/emm-native-turn/trace.json')))
const bryce = trace.frames[0].bryceHead
  ? JSON.parse((await read('bryce-bind.ts')).toString().split('\n')[0].replace(/^export default /,'')) : []
const scenario = JSON.parse(await readFile(resolve(root,process.argv[3] ?? '.local/ponton-reference/turn180-full-run-W.json')))
const settle=Math.round(scenario.settle*scenario.fps)
for(let tick=0; tick<settle; tick++) player.step(0,0)
const samples=[]
let equal=0, maxRoot=0, maxToe=0, bryceError=0
for (const [i,expected] of trace.frames.entries()) {
  const last=trace.frames[i-1]
  if (last) player.step(last.right,last.fwd,last.walk)
  const s=player.state
  if (s[5]===expected.pose) equal++
  const error=Math.hypot(s[0]-expected.avatar.x,s[1]-expected.avatar.z)
  maxRoot=Math.max(maxRoot,error)
  for (const [bone,point] of [['LeftToe',expected.leftToe],['RightToe',expected.rightToe]]) {
    const k=7+3*meta.joints.findIndex(j=>j.name===bone)
    maxToe=Math.max(maxToe,Math.hypot(s[k]-point.x,s[k+1]-point.y,s[k+2]-point.z))
  }
  if(expected.bryceHead) {
    const rotation=[], point=[]
    for(const b of bryce) {
      rotation.push(mul(player.orientations.subarray(b.source*4,b.source*4+4),b.align))
      const offset=b.parent<0 ? s.subarray(7+b.source*3,10+b.source*3) : rotate(rotation[b.parent],b.offset)
      const p=Array.from(offset,(x,j)=>x+(b.parent<0 ? 0 : point[b.parent][j]))
      point.push(p)
      const key=b.name.split('_').pop()
      const target={Head:expected.bryceHead,LeftToe:expected.bryceLeftToe,RightToe:expected.bryceRightToe}[key]
      if(target) bryceError=Math.max(bryceError,Math.hypot(p[0]-target.x,p[1]-target.y,p[2]-target.z))
    }
  }
  if(i<3 || i%15===0) samples.push([i,expected.pose,s[5],+error.toFixed(4)])
}
const interacting=trace.frames.filter(f=>f.nearbyPenalties>0).length
console.log(JSON.stringify({scenario:scenario.id,frames:trace.frames.length,equal,maxRoot,maxToe,bryceError,interacting,samples}))
assert.equal(equal,trace.frames.length,'Unity and SDK pose selection diverged')
assert(maxRoot<.005 && maxToe<.01,'Root or feet diverged from Unity')
assert(bryceError<.01,'Bryce skin head or toes diverged from native display')
