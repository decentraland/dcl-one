import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {createGaspMovementFrameStream,installGaspMovementFrames} from '../../references/gasp-mover/avatar-movement-frames.ts'
import {createGaspMoverGroundDrive} from '../../references/gasp-mover/ground.ts'

const require=createRequire(import.meta.url)
const {Reader,Writer}=require('protobufjs/minimal')
const movement={serialize(value,out){out.writeBuffer(Writer.create().uint32(29).float(value.orientation).finish(),false)}}
const info={deserialize(){return {stepTime:1/60}}}
installGaspMovementFrames(movement,info)
installGaspMovementFrames(movement,info)
const stream=createGaspMovementFrameStream()
const output=[]
const builder={writeBuffer(bytes,withSize){assert(!withSize);output.push(Buffer.from(bytes))}}
movement.serialize({orientation:45,inputFrames:stream.request},builder)
assert.deepEqual([...output[1]],[74,0])

function frameTail(rows,droppedThroughFrame){
  const writer=Writer.create().uint32(13).float(1/60).uint32(90).fork()
  if(droppedThroughFrame!==undefined)writer.uint32(8).uint32(droppedThroughFrame)
  for(const [frame,buttons,yaw,dt=1/60] of rows){
    writer.uint32(18).fork().uint32(8).uint32(frame).uint32(21).float(dt)
      .uint32(24).uint32(buttons).uint32(37).float(yaw).ldelim()
  }
  const data=writer.ldelim().finish()
  const prefixed=Buffer.concat([Buffer.alloc(10),data,Buffer.alloc(4)])
  return info.deserialize({buffer:()=>prefixed,currentReadOffset:()=>10,remainingBytes:()=>data.length}).movementInput
}

const samples=[]
const use=(input,dt)=>samples.push({input:{...input},dt})
const tail=frameTail([[0xfffffffe,33,90],[0xffffffff,4,-90],[0,16,0]])
assert.equal(stream.drain(tail,use),3)
assert.equal(stream.drain(tail,use),0)
assert.deepEqual(samples.map(row=>row.input),[
  {forward:1,right:0,cameraYaw:Math.PI/2,walk:false,sprint:true},
  {forward:0,right:-1,cameraYaw:-Math.PI/2,walk:false,sprint:false},
  {forward:0,right:0,cameraYaw:0,walk:true,sprint:false},
])
assert.equal(stream.request.acknowledgedFrame,0)
assert.equal(stream.drain(frameTail([[3,8,45]],2),use),1)
assert.equal(stream.dropped,2)
assert.equal(stream.drain(frameTail([[3,8,45],[4,2,0]]),use),1)
assert.equal(stream.steps,5)
stream.reset(frameTail([[0xffffffff,0,0]]))
output.length=0
movement.serialize({orientation:45,inputFrames:stream.request},builder)
const receipt=Reader.create(output[1])
assert.equal(receipt.uint32(),74)
assert.equal(receipt.uint32(),6)
assert.equal(receipt.uint32(),8)
assert.equal(receipt.uint32(),0xffffffff)
assert.equal(receipt.pos,receipt.len)
assert.equal(stream.drain(frameTail([[0xffffffff,0,0],[0,0,0]]),use),1)
assert.equal(stream.drain(frameTail([[1,0,0,0]]),use),1)
assert.equal(samples.at(-1).dt,0)
assert.equal(stream.request.acknowledgedFrame,1)
console.log('Movement input stream preserves order, ACK, uint32 wrap and dropped ticks.')

const idle={forward:0,right:0,cameraYaw:.4,walk:false,sprint:false}
const sprint={...idle,forward:1,sprint:true}
const walkBack={...idle,forward:-1,walk:true,cameraYaw:-.9}
const groundFrames=[
  ...Array.from({length:60},(_,i)=>[idle,i%2 ? .0163 : .0169]),
  ...Array.from({length:24},()=>[sprint,1/60]),
  [walkBack,.0271],[walkBack,.0204],[idle,.0318],[idle,.0005],[idle,.114],
  [{...idle,right:1},.0337],[{...idle,right:1},.0129],
]

for(const walkControl of ['requested-gait','physical-key']){
  const drive=createGaspMoverGroundDrive(walkControl)
  const control=createGaspMoverGroundDrive(walkControl)
  drive.reset(3,-2,.2,idle.cameraYaw,1)
  control.reset(3,-2,.2,idle.cameraYaw,1)
  const displacement={x:1,z:1}
  assert.equal(drive.predictStepDisplacement(0,displacement),displacement)
  assert.deepEqual(displacement,{x:0,z:0})
  const predictedPath=new Float64Array(9)
  const controlPath=new Float64Array(9)
  for(const [input,dt] of groundFrames){
    const before={...drive.state}
    const previousCommand={...drive.command}
    drive.predictStepDisplacement(.0189,displacement)
    drive.predictStepDisplacement(dt,displacement)
    assert.deepEqual(drive.state,before)
    assert.deepEqual(drive.command,previousCommand)
    assert.deepEqual(drive.predictTrajectory(predictedPath,2),control.predictTrajectory(controlPath,2))
    const next=drive.step(input,dt)
    assert.deepEqual(displacement,{x:next.x-before.x,z:next.z-before.z})
    assert.deepEqual(next,control.step(input,dt))
    assert.deepEqual(drive.command,control.command)
  }
}
console.log('Ground lookahead matches the next step through warmup, sprint, reversal and release without changing the solver.')
