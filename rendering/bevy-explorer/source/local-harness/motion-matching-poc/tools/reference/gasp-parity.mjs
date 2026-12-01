import assert from 'node:assert/strict'
import {readFile,readdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {gaspPlayer} from '../../references/gasp.ts'

const [bankDir, sourceDir, output, include=''] = process.argv.slice(2)
assert(bankDir && sourceDir && output, 'Pass the GASP bank, native trace directory and output path')
const data = JSON.parse(await readFile(join(bankDir,'motion.json'),'utf8'))
const packed = process.env.MM_GASP_PACKED==='1'
if (packed) data.poseEncoding='i16'
const payload = await readFile(join(bankDir,packed ? 'motion-packed.bin' : 'motion.bin'))
const files = (await readdir(sourceDir)).filter(file=>file.endsWith('.headless.ndjson') && file.includes(include)).sort()
const wrap = x => Math.atan2(Math.sin(x),Math.cos(x))
const cases = []

// The source tapes separate gait changes from turns. An interactive player can issue both at once.
const interactive = gaspPlayer(data,payload)
interactive.reset(Math.PI*.72)
for (const [ticks,x,z,walk,sprint] of [[85,1,0,true,false],[85,0,-1,false,false],[100,-1,0,false,true]]) {
  for (let i=0;i<ticks;i++) interactive.step(x,z,walk,sprint)
  assert(x*interactive.state[3]+z*interactive.state[4]>1, 'Turning while changing gait lost the new direction')
}

for (const file of files) {
  const raw = await readFile(join(sourceDir,file),'utf8')
  const [header,...events] = raw.trim().split(/\r?\n/).map(line=>JSON.parse(line))
  const frames = events.filter(row=>row.type==='frame')
  const port=gaspPlayer(data,payload)
  const origin = frames[0].actor
  const errors = {root:0, speed:0, heading:0, pose:0, height:0}
  const pairs = []
  let maxRoot = 0, same = 0, elevation = 0, apex = 0
  let airFrames = 0, airSpeedError = 0, airFootError = 0
  for (const row of frames) {
    const {forward,right,walk,sprint,jump,cameraYawDegrees} = row.input
    const a = cameraYawDegrees*Math.PI/180
    const magnitude = Math.hypot(forward,right) || 1
    const x = (right*Math.cos(a)+forward*Math.sin(a))/magnitude
    const z = (forward*Math.cos(a)-right*Math.sin(a))/magnitude
    port.step(x,z,walk,sprint,jump,elevation<.025,a)
    elevation = Math.max(0,elevation+port.verticalSpeed/60)
    apex = Math.max(apex,elevation)
    const v = port.state
    const rootError = Math.hypot(v[0]-(row.actor[1]-origin[1])/100,v[1]-(row.actor[0]-origin[0])/100)
    const speedError = Math.hypot(v[3]-row.velocity[1]/100,v[4]-row.velocity[0]/100)
    const pawn = row.actor
    const yaw = Math.atan2(2*(pawn[6]*pawn[5]+pawn[3]*pawn[4]), 1-2*(pawn[4]**2+pawn[5]**2))
    const boneError = names => names.reduce((sum,name) => {
      const t = row.joints[name]
      const j = data.bones.indexOf(name)
      return sum+Math.hypot(v[7+j*3]-v[0]-(t[1]-pawn[1])/100,
        v[8+j*3]-(t[2]-pawn[2]+row.capsuleHalfHeight)/100,v[9+j*3]-v[1]-(t[0]-pawn[0])/100)**2
    },0)/names.length
    const nativeClip = row.blendStackSources.find(source=>source.role==='main')?.nodes.find(node=>node.asset)?.asset.split('.').pop()
    same += Number(nativeClip===port.clip)
    errors.root += rootError**2
    errors.speed += speedError**2
    errors.heading += wrap(yaw-v[2])**2
    errors.pose += boneError(['pelvis','head','foot_l','foot_r','ball_l','ball_r'])
    errors.height += (elevation-(row.actor[2]-origin[2])/100)**2
    if (!row.grounded && file.startsWith('jump-')) {
      airFrames++
      airSpeedError += speedError**2
      airFootError += boneError(['foot_l','foot_r','ball_l','ball_r'])
    }
    maxRoot = Math.max(maxRoot,rootError)
    assert(v.every(Number.isFinite), file+': '+row.tick)
    pairs.push([row.tick,v[0],v[1],v[3],v[4],v[2],port.segment.id,port.clip,port.phase])
  }
  if (airFrames) {
    const nativeApex = Math.max(...frames.map(row=>(row.actor[2]-origin[2])/100))
    assert(Math.abs(apex-nativeApex)<.035, file+': jump apex drift')
  }
  const result = {scenario:header.tape.name,frames:frames.length, same, maxRoot,
    rootRmsM:Math.sqrt(errors.root/frames.length), velocityRmsMps:Math.sqrt(errors.speed/frames.length),
    yawRmsDeg:Math.sqrt(errors.heading/frames.length)*180/Math.PI,
    relativePoseRmsM:Math.sqrt(errors.pose/frames.length), heightRmsM:Math.sqrt(errors.height/frames.length), apex,
    ...(airFrames ? {airFrames, airVelocityRmsMps:Math.sqrt(airSpeedError/airFrames),
      airFootRmsM:Math.sqrt(airFootError/airFrames)} : {})}
  cases.push({...result,pairs})
  console.log(result.scenario, JSON.stringify([result.rootRmsM,result.velocityRmsMps,result.yawRmsDeg,result.relativePoseRmsM,result.heightRmsM,result.apex].map(v=>+v.toFixed(3))))
}
await writeFile(output,JSON.stringify(cases)+'\n')
