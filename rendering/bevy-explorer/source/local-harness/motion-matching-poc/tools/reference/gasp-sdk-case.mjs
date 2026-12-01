import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'

const [input,output]=process.argv.slice(2)
assert(input&&output,'Pass a captured GASP input tape and local SDK case path')
const tape=JSON.parse(await readFile(input,'utf8'))
assert(tape.hz===60 && Number.isInteger(tape.settle) && tape.frames.length>tape.settle && tape.name)
const frames=tape.frames.slice(tape.settle)
const events=[],camera=[]
for(const [i,frame] of frames.entries()){
  const {forward:fwd,right,walk,sprint,jump,cameraYawDegrees:yaw}=frame
  const t=i/tape.hz
  assert([-1,0,1].includes(fwd)&&[-1,0,1].includes(right)&&Number.isFinite(yaw))
  const previous=events[events.length-1]
  if(!previous||fwd!==previous.fwd||right!==previous.right||walk!==previous.walk||sprint!==previous.sprint||jump!==previous.jump){
    events.push({t,fwd,right,walk,sprint,jump})
  }
  camera.push({t,yaw,pitch:0})
}
const captureTimes=tape.captureTicks.map(tick=>(tick-tape.settle)/tape.hz)
await writeFile(output,JSON.stringify({format:2,id:tape.name,fps:tape.hz,settle:tape.settle/tape.hz,
  duration:frames.length/tape.hz,camera_yaw:camera[0].yaw,camera,events,captureTimes,
  sourceWalkControl:tape.keys.walkToggle?'requested-gait':'physical-key'}))
