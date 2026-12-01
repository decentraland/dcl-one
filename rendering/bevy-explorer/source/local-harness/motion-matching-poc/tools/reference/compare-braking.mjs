// Compare original controller dynamics on the shared D -> A -> release drill.
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {lateralReversals} from './lateral-reversals.mjs'

const local=resolve(import.meta.dirname,'../../.local')
const text=path=>readFile(resolve(local,path),'utf8')
const json=async path=>JSON.parse(await text(path))
const lines=async path=>(await text(path)).trim().split(/\r?\n/).map(JSON.parse)
async function motion(mode,id) {
  if(['simple','classic'].includes(mode)) {
    const {frames}=await json('cpp-native/'+mode+'/'+id+'.json')
    return frames.map((r,i)=>[(i+1)/60,r.x,r.z])
  }
  if(mode==='ponton'||mode==='emm') {
    const {frames}=await json(mode+'-parity/'+id+'/trace.json')
    return frames.map(r=>{const p=mode==='emm'?r.avatar:r.simulation;return [r.t,p.x,p.z]})
  }
  if(mode==='voxell')return (await json('voxell-parity/'+id+'/trace.json')).frames.map(r=>[r.t,...r.root])
  if(mode==='sousa')return (await lines('sousa-reference/flat-'+id+'.jsonl')).map(r=>[r.tick/60,r.position[0],r.position[2]])
  if(mode==='orpan')return (await json('orpan-port/'+id+'.json')).map(r=>[(r.tick+1)/60,...r.position])
  if(mode==='carousel')return (await lines('carousel-traces/'+id+'.jsonl')).map(r=>[(r.tick+1)/50-1,r.x,r.z])
  const [columns,...rows]=(await text('o3de-native/parity/'+id+'.csv')).trim().split(/\r?\n/).map(s=>s.split(','))
  return rows.map(r=>[(Number(r[columns.indexOf('tick')])+1)/60,Number(r[columns.indexOf('rootX')]),Number(r[columns.indexOf('rootY')])])
}
const round=(x,n=3)=>Number(x.toFixed(n)),results=[]
for (const mode of ['simple','classic','ponton','voxell','sousa','orpan','carousel','emm','o3de']) {
  for (const {id,events} of lateralReversals) {
    const samples=await motion(mode,id),edge=events[1].t,release=events[2].t
    const at=t=>samples.reduce((best,p)=>Math.abs(p[0]-t)<Math.abs(best[0]-t)?p:best)
    const delta=(a,b)=>[b[1]-a[1],b[2]-a[2]]
    const a=at(edge-.25),b=at(edge),v=delta(a,b),norm=Math.hypot(...v)
    const direction=v.map(x=>x/(norm||1))
    const before=norm/(b[0]-a[0])
    // Suppress single-tick mocap jitter. Require 100 ms of opposite travel
    // at more than 10 cm/s before counting the first reversal.
    const reversed=samples.find(p=>{
      if(p[0]<edge || p[0]+.1>release)return false
      const later=at(p[0]+.1),d=delta(p,later)
      return d[0]*direction[0]+d[1]*direction[1]<-.1*(later[0]-p[0])
    })
    const post=samples.filter(p=>p[0]>=release-1e-5)
    let travel=0
    for(let i=1;i<post.length;i++)travel+=Math.hypot(...delta(post[i-1],post[i]))
    results.push({mode,gait:id.slice(5),preTurnMetersPerSec:round(before),netMetersBeforeTurn:round(Math.hypot(...delta(at(0),b))),
      reversalMs:before>=.2 && reversed?Math.round(1000*(reversed[0]-edge)):null,firstSecondAfterReleaseMeters:round(travel)})
  }
}
await writeFile(resolve(local,'native-lateral-braking.json'),JSON.stringify(results,null,2))
console.table(results)
