import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gaspPlayer } from '../../references/gasp.ts'
import { readGaspCapture } from './gasp-motion-report.mjs'
import { measureGround, oracleFailures } from './ground-motion-report.mjs'
import { groundFootSupport } from './ground-foot-support.mjs'

const root=resolve(import.meta.dirname,'../../.local/night-gasp')
const args=process.argv.slice(2)
const delivered=args.includes('--delivered')
const verify=args.includes('--verify')
const [output, ...inputs]=args.filter(arg=>!['--delivered','--verify'].includes(arg))
assert(output && inputs.length, 'Pass output directory and original Mover capture files or directories')
await mkdir(output,{recursive:true})
const bank=join(root,'export')
const data=JSON.parse(await readFile(join(bank,'motion.json'),'utf8'))
const player=gaspPlayer({...data,poseEncoding:'i16'},await readFile(join(bank,'motion-packed.bin')))
const radians=Math.PI/180
const actorYaw=([,,,x,y,z,w])=>Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z))
const activeClip=frame=>frame.blendStackSources.find(source=>source.role==='main' && source.mesh===frame.mesh)?.nodes
  .find(n=>n.kind==='AnimNode_BlendStack' && n.asset)
const metricsBones=['pelvis','spine_05','head','clavicle_l','clavicle_r',...data.feet.map(i=>data.bones[i])]
const checked=new Map(metricsBones.map(bone=>[bone,data.bones.indexOf(bone)]))
assert([...checked.values()].every(i=>i>=0),'Missing torso or support bone')
const footKeys=['ball_l','ball_r']
const records=[]
for (const input of inputs) {
  const files=input.endsWith('.ndjson') ? [input] : (await readdir(input)).filter(f=>f.endsWith('.headless.ndjson')).map(f=>join(input,f))
  for (const file of files) {
    const {header,frames}=await readGaspCapture(file)
    assert.equal(header.movement,'Mover')
    if (!frames.every(f=>f.grounded && !f.input.jump)) continue
    const start=header.tape.settle
    assert(Number.isInteger(start) && start>0 && start<frames.length)
    const capsuleHeights=frames.slice(start-1).map(f=>f.actor[2]-f.capsuleHalfHeight)
    const floorRange=(Math.max(...capsuleHeights)-Math.min(...capsuleHeights))/100
    if (floorRange>.025) {
      console.log(JSON.stringify({scenario:header.tape.name,skipped:'non-flat',floorRange}))
      continue
    }
    player.reset(actorYaw(frames[0].actor))
    const synthetic=[], native=[]
    const [ox,oy]=frames[start-1].capsule
    const nativeFeet=[], syntheticFeet=[]
    let ux=0, uz=0, same=0, comparable=0, squaredPose=0, maxPose=0, samples=0
    for (const [i,row] of frames.entries()) {
      const {forward,right,walk,sprint,cameraYawDegrees}=row.input
      const yaw=cameraYawDegrees*radians
      assert(!delivered || row.moverInput?.length===3, 'Missing input consumed by the native Mover')
      const inputX=delivered ? row.moverInput[1] : right*Math.cos(yaw)+forward*Math.sin(yaw)
      const inputZ=delivered ? row.moverInput[0] : forward*Math.cos(yaw)-right*Math.sin(yaw)
      const length=Math.max(1,Math.hypot(inputX,inputZ))
      player.step(inputX/length,inputZ/length,walk,sprint,false,true,yaw)
      const [x,z,facing,vx,vz]=player.state
      if (i<start) { ux=x; uz=z; continue }
      const t=(i-start)/60
      synthetic.push({t,x:x-ux,z:z-uz,vx,vz,yaw:facing/radians})
      native.push({t,x:(row.capsule[1]-oy)/100,z:(row.capsule[0]-ox)/100,
        vx:row.velocity[1]/100,vz:row.velocity[0]/100,yaw:actorYaw(row.actor)/radians})
      const nativeFoot={t,vx:row.velocity[1]/100,vz:row.velocity[0]/100,floor:(row.capsule[2]-row.capsuleHalfHeight)/100}
      const syntheticFoot={t}
      for (const key of footKeys) {
        const [px,py,pz]=row.joints[key]
        const at=7+checked.get(key)*3
        nativeFoot[key]={x:(py-oy)/100,y:pz/100,z:(px-ox)/100}
        syntheticFoot[key]={x:player.state[at]-ux,y:player.state[at+1],z:player.state[at+2]-uz}
      }
      nativeFeet.push(nativeFoot)
      syntheticFeet.push(syntheticFoot)
      const clip=activeClip(row)
      if (clip) {
        comparable++
        same+=Number(player.clip===clip.asset.split('.').pop())
      }
      for (const [bone,index] of checked) {
        const [px,py,pz]=row.joints[bone]
        const at=7+index*3
        const error=Math.hypot(player.state[at]-x-(py-row.actor[1])/100,
          player.state[at+1]-(pz-row.actor[2]+row.capsuleHalfHeight)/100,player.state[at+2]-z-(px-row.actor[0])/100)
        squaredPose+=error**2
        maxPose=Math.max(maxPose,error)
        samples++
      }
    }
    const metrics=measureGround(native,synthetic)
    const support=groundFootSupport(nativeFeet,syntheticFeet,footKeys)
    const report={scenario:header.tape.name,file:resolve(file),delivered,metrics,failures:oracleFailures(metrics),
      pose:{samples,rmsMetres:Math.sqrt(squaredPose/samples),maxMetres:maxPose},clipMatches:same,clipFrames:comparable,support}
    records.push(report)
    await writeFile(join(output,report.scenario+'.world.json'),JSON.stringify({native,synthetic,nativeFeet,syntheticFeet})+'\n')
    console.log(JSON.stringify({scenario:report.scenario,peakMetres:metrics.positionMax,headingDegrees:metrics.headingMax,
      poseMaxMetres:maxPose,clip:[same,comparable],supportWindows:support.intervals.length,worstSupport:support.worst}))
  }
}
assert(records.length,'No complete flat Mover captures')
await writeFile(join(output,'summary.json'),JSON.stringify(records,null,2)+'\n')
if (verify && records.some(r=>r.failures.length || !r.support.worst || r.support.worst.error>.035)) process.exitCode=1
