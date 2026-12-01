import {readFileSync,readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {carouselPlayer} from '../../references/carousel.ts'

const root=fileURLToPath(new URL('../../',import.meta.url))
const bank=resolve(root,'.local/carousel-data')
const traces=process.argv[3] ?? resolve(root,'.local/carousel-traces')
const scenarios=process.argv[2] ?? resolve(root,'.local/carousel-fixtures')
const json=file=>JSON.parse(readFileSync(file,'utf8'))
const features=readFileSync(resolve(bank,'features.bin'))
const data=json(resolve(bank,'meta.json'))
const player=carouselPlayer(data,new Float32Array(features.buffer,features.byteOffset,features.length/4),readFileSync(resolve(bank,'poses.bin')))
const stats={scenarios:0,ticks:0,frameErrors:0,searchErrors:0,rootMax:0,velocityMax:0,yawMax:0,jointMax:0,rotationMax:0,pathMax:0}
for(const file of readdirSync(scenarios).filter(f=>f.endsWith('.json'))){
  const scenario=json(resolve(scenarios,file))
  player.reset()
  const lines=readFileSync(resolve(traces,scenario.id+'.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse)
  let event=-1,errors=0,lastSearch=0,firstError
  for(const sample of lines){
    const t=sample.tick*data.fixedDt-scenario.settle
    while(event+1<scenario.events.length && scenario.events[event+1].t<=t+.00001)event++
    const keys=event<0 ? {}:scenario.events[event]
    const yaw=keys.setCameraYaw?keys.cameraYaw:scenario.camera_yaw
    player.step(keys.right??0,keys.fwd??0,yaw*Math.PI/180)
    const state=player.state
    if(state[5]!==sample.frame){errors++;firstError??=[sample.tick,sample.frame,state[5]]}
    if((state[6]!==lastSearch)!==sample.search)stats.searchErrors++
    lastSearch=state[6]
    stats.rootMax=Math.max(stats.rootMax,Math.hypot(sample.x-state[0],sample.z-state[1]))
    stats.velocityMax=Math.max(stats.velocityMax,Math.hypot(sample.vx-state[3],sample.vz-state[4]))
    const angle=sample.yaw*Math.PI/180-state[2]
    stats.yawMax=Math.max(stats.yawMax,Math.abs(Math.atan2(Math.sin(angle),Math.cos(angle)))*180/Math.PI)
    for(let i=0;i<sample.points.length;i+=3){
      stats.jointMax=Math.max(stats.jointMax,Math.hypot(...sample.points.slice(i,i+3).map((v,k)=>v-state[7+i+k])))
      const j=i/3*4,p=player.orientations.subarray(j,j+4),q=sample.rotations.slice(j,j+4)
      const dot=Math.abs(q.reduce((sum,v,k)=>sum+v*p[k],0))/(Math.hypot(...q)*Math.hypot(...p))
      stats.rotationMax=Math.max(stats.rotationMax,2*Math.acos(Math.min(1,dot))*180/Math.PI)
    }
    for(let i=0;i<sample.path.length;i+=3)stats.pathMax=Math.max(stats.pathMax,Math.hypot(...sample.path.slice(i,i+3).map((v,k)=>v-player.path[i+k])))
    stats.ticks++
  }
  stats.scenarios++; stats.frameErrors+=errors
  if(errors) console.log(scenario.id,errors,firstError)
}
console.log(JSON.stringify(stats))
if(stats.frameErrors || stats.searchErrors || stats.rootMax>.002 || stats.yawMax>.3 || stats.jointMax>.005 || stats.rotationMax>.4 || stats.pathMax>.002)process.exitCode=1
