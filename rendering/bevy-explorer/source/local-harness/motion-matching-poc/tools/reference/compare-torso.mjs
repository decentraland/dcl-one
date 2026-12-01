import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {readPoseClip} from './pose-clip.mjs'

// Usage: node tools/reference/compare-torso.mjs <player-GLB folder> <hip,left arm,right arm> <trace.jsonl> [...]
const [clips,rig,...traces]=process.argv.slice(2)
assert(clips && rig?.split(',').length===3 && traces.length)
const names=rig.split(',')
const dcl=['Avatar_Hips','Avatar_LeftArm','Avatar_RightArm']
const parse=path=>JSON.parse(readFileSync(path,'utf8'))
const degrees=180/Math.PI
const animations=new Map()

function tilt([hip,left,right]) {
  const x=left[0]-right[0],z=left[2]-right[2]
  const width=Math.hypot(x,z)
  if(width<.01) return undefined
  const [dx,dy,dz]=hip.map((v,i)=>(left[i]+right[i])*.5-v)
  if (dy<.10) return undefined
  return [Math.atan2((dx*z-dz*x)/width,dy)*degrees,Math.atan2((dx*x+dz*z)/width,dy)*degrees]
}

for(const trace of traces) {
  const prefix=trace.replace(/\.jsonl$/,'')
  const frames=readFileSync(trace,'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(row=>row.type==='frame')
  const packets=new Map()
  for(const packet of parse(prefix+'.right-rig.json')) {
    const joints=packets.get(packet.tick)??new Map()
    for(const [name,...data] of packet.joints) joints.set(String(name),data.slice(0,3))
    packets.set(packet.tick,joints)
  }
  const worker=parse(prefix+'.worker.json')
  const rows=[]
  let last=-1
  for(const row of frames) {
    const delivered=row.extra?.stage?.reply?.relay?.b_put
    if(delivered!==undefined) while(last+1<worker.length && worker[last+1][0]<delivered+1) last++
    if(last<0) continue
    const native=names.map(name=>packets.get(worker[last][1])?.get(name))
    const active=row.extra?.anim?.find(({w})=>w>=.95)
    if(!active?.clip.startsWith('mm_') || native.some(v=>!v)) continue
    if(!animations.has(active.clip)) animations.set(active.clip,readPoseClip(join(clips,active.clip+'.glb'),dcl))
    const player=tilt(animations.get(active.clip)(active.t)), reference=tilt(native)
    if(!player || !reference)continue
    rows.push({time:row.t,clip:active.clip,player,reference,delta:player.map((v,i)=>v-reference[i])})
  }
  assert(rows.length>15,'Too few comparable torso samples for '+trace)
  const percentile=(arr,f)=>arr.toSorted((a,b)=>a-b)[Math.floor((arr.length-1)*f)]
  const round=n=>+n.toFixed(2)
  const axis=(i)=>({
    bias:round(percentile(rows.map(r=>r.delta[i]),.5)),
    p95Error:round(percentile(rows.map(r=>Math.abs(r.delta[i])),.95)),
    positivePeak:rows.reduce((a,b)=>a.delta[i]>=b.delta[i]?a:b),
    negativePeak:rows.reduce((a,b)=>a.delta[i]<=b.delta[i]?a:b),
  })
  console.log(JSON.stringify({trace,frames:rows.length,pitch:axis(0),roll:axis(1)}))
}
