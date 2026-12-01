import type {GaspMoverControl} from './ground.ts'

export type GaspMovementInputRequest = {acknowledgedFrame?:number}
type MovementFrame = {frame:number,dt:number,buttons:number,cameraYaw:number}
export type GaspMovementInputTail = {droppedThroughFrame?:number,frames:MovementFrame[]}
type Builder = {writeBuffer(bytes:Uint8Array,writeLength:boolean):unknown}
type BufferReader = {buffer():Uint8Array,currentReadOffset():number,remainingBytes():number}
const UINT32_MAX=0xffffffff
const CAPACITY=32
const radians=Math.PI/180

function decodeInputTail(bytes:Uint8Array):GaspMovementInputTail|undefined {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let cursor=0

  function readVariable(end:number){
    let value=0
    for(let shift=0;shift<=28;shift+=7){
      if(cursor>=end)throw new Error('Truncated SDK input-frame packet')
      const byte=bytes[cursor++]
      if(shift===28 && byte>15)throw new Error('Invalid SDK uint32 field')
      value+=(byte&127)*2**shift
      if(byte<128)return value
    }
    throw new Error('Invalid SDK input-frame varint')
  }

  function dataEnd(end:number){
    const length=readVariable(end), last=cursor+length
    if(last>end)throw new Error('Truncated SDK input-frame record')
    return last
  }

  function skip(wire:number,end:number) {
    if(wire===0){
      let n=0
      while(cursor<end&&n++<10)if(bytes[cursor++]<128)return
      throw new Error('Invalid SDK input-frame field')
    }
    if(wire===2){cursor=dataEnd(end);return}
    if(wire!==1&&wire!==5)throw new Error('Unsupported SDK wire field')
    cursor+=wire===1?8:4
    if(cursor>end)throw new Error('Truncated SDK fixed field')
  }

  function readFrame(end:number):MovementFrame {
    const row={frame:0,dt:0,buttons:0,cameraYaw:0}
    while(cursor<end){
      const tag=readVariable(end)
      if(tag===8)row.frame=readVariable(end)
      else if(tag===24)row.buttons=readVariable(end)
      else if(tag===21||tag===37){
        if(cursor+4>end)throw new Error('Truncated SDK input-frame float')
        const value=view.getFloat32(cursor,true)
        if(tag===21)row.dt=value
        else row.cameraYaw=value
        cursor+=4
      }else skip(tag&7,end)
    }
    if(!(Number.isFinite(row.dt)&&row.dt>=0) || row.buttons>63 || !Number.isFinite(row.cameraYaw)) {
      throw new Error('Invalid SDK movement sample')
    }
    return row
  }

  const tail:GaspMovementInputTail={frames:[]}
  let found=false
  while(cursor<bytes.length){
    const tag=readVariable(bytes.length)
    if(tag!==90){skip(tag&7,bytes.length);continue}
    found=true
    const end=dataEnd(bytes.length)
    while(cursor<end){
      const field=readVariable(end)
      if(field===8)tail.droppedThroughFrame=readVariable(end)
      else if(field===18){
        if(tail.frames.length>=CAPACITY)throw new Error('Too many SDK input frames')
        tail.frames.push(readFrame(dataEnd(end)))
      }else skip(field&7,end)
    }
  }
  return found?tail:undefined
}

const installed=new WeakSet<object>()

export function installGaspMovementFrames<Movement,Info,Writer extends Builder,Reader extends BufferReader>(
  movement:{serialize(value:Movement,builder:Writer):unknown},
  info:{deserialize(reader:Reader):Info},
) {
  if(installed.has(info))return
  const write=movement.serialize.bind(movement)
  const read=info.deserialize.bind(info)
  const wire=new Uint8Array(8)
  movement.serialize=(value,builder)=>{
    write(value,builder)
    const request=(value as Movement & {inputFrames?:GaspMovementInputRequest}).inputFrames
    if(!request)return
    const ack=request.acknowledgedFrame
    wire[0]=74
    let length=2
    if(ack!==undefined){
      if(!Number.isInteger(ack)||ack<0||ack>UINT32_MAX)throw new Error('Invalid SDK movement frame ACK')
      wire[length++]=8
      let remaining=ack
      do {
        const next=remaining>>>7
        wire[length++]=(remaining&127)|(next?128:0)
        remaining=next
      } while(remaining)
    }
    wire[1]=length-2
    builder.writeBuffer(wire.subarray(0,length),false)
  }
  info.deserialize=(reader)=>{
    const start=reader.currentReadOffset()
    const bytes=reader.buffer().subarray(start,start+reader.remainingBytes())
    const value=read(reader) as Info & {movementInput?:GaspMovementInputTail}
    const tail=decodeInputTail(bytes)
    if(tail)value.movementInput=tail
    return value
  }
  installed.add(info)
}

const next=(frame:number,after:number)=>((frame-after)>>>0)

/** Consumes each engine input sample once, independently of scene update cadence. */
export function createGaspMovementFrameStream() {
  const request:GaspMovementInputRequest={}
  const input:GaspMoverControl={right:0,forward:0,cameraYaw:0,walk:false,sprint:false}
  let dropped=0,steps=0
  function reset(tail?:Readonly<GaspMovementInputTail>) {
    request.acknowledgedFrame=tail?.frames[tail.frames.length-1]?.frame
    dropped=steps=0
  }
  function drain(tail:Readonly<GaspMovementInputTail>,run:(value:Readonly<GaspMoverControl>,dt:number,source:Readonly<MovementFrame>)=>void) {
    const cut=tail.droppedThroughFrame
    const last=request.acknowledgedFrame
    if(cut!==undefined && (last===undefined || (next(cut,last)>0&&next(cut,last)<0x80000000))){
      dropped+=last===undefined?1:next(cut,last)
      request.acknowledgedFrame=cut
    }
    let advanced=0
    for(const frame of tail.frames){
      const ack=request.acknowledgedFrame
      const distance=ack===undefined?1:next(frame.frame,ack)
      if(distance===0||distance>=0x80000000)continue
      if(distance>1)dropped+=distance-1
      input.forward=Number(Boolean(frame.buttons&1))-Number(Boolean(frame.buttons&2))
      input.right=Number(Boolean(frame.buttons&8))-Number(Boolean(frame.buttons&4))
      input.walk=Boolean(frame.buttons&16)
      input.sprint=Boolean(frame.buttons&32)
      input.cameraYaw=frame.cameraYaw*radians
      run(input,frame.dt,frame)
      request.acknowledgedFrame=frame.frame
      advanced++
    }
    steps+=advanced
    return advanced
  }
  return {request,reset,drain,get dropped(){return dropped},get steps(){return steps}}
}
