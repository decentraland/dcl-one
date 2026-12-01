import assert from 'node:assert/strict'
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const [input, output, ...options] = process.argv.slice(2)
assert(input && output, 'Pass the local raw clip bank and output directory')
const value = key => options.find(arg=>arg.startsWith(key+'='))?.slice(key.length+1)
const readJson = async path => JSON.parse(await readFile(path,'utf8'))
const meta = await readJson(join(input,'clips.json'))
const rate = Number(value('--rate') ?? meta.rate)
assert(meta.runtimePoses && !meta.encoding && rate > 0 && meta.rate % rate === 0, 'Invalid Unreal input or sample rate')
const source = await readFile(join(input,'clips.bin'))
const pose = new Float32Array(source.buffer,source.byteOffset,source.byteLength/4)
const stride = meta.bones.length*7
assert(pose.length % stride === 0, 'Invalid Unreal pose bank size')
const indexDirectory = value('--index-dir')
const axisPositions = options.includes('--axis-positions')
let selection = meta.clips, blendSpaces = meta.blendSpaces
if (indexDirectory) {
  const chooser = await readFile(join(indexDirectory,'mover-chooser.json'),'utf8')
  const databases = await Promise.all((await readdir(indexDirectory))
    .filter(name=>name.startsWith('PSD ') && name.endsWith('.json') && !name.includes('Traversal'))
    .map(name=>readJson(join(indexDirectory,name))))
  assert(databases.length, 'No planar GASP banks found')
  const possible = new Set(databases.flatMap(database=>database.assets.map(asset=>asset.path)))
  blendSpaces = meta.blendSpaces.filter(space=>possible.has(space.path) || chooser.includes(space.path))
  for (const space of blendSpaces) for (const sample of space.samples) possible.add(sample.path)
  selection = selection.filter(clip=>possible.has(clip.path) || chooser.includes(clip.path))
}
assert(selection.length, 'No planar GASP clips selected')

const step = meta.rate/rate
let first = 0
const clips = selection.map(clip=>{
  const count = Math.ceil(clip.duration*rate-1e-5)+1
  const result = {...clip,first,count}
  first+=count
  return result
})

function forEachSample(callback) {
  for (const [index,clip] of selection.entries()) {
    for (let frame=0; frame<clips[index].count; frame++) {
      const start = (clip.first+Math.min(clip.count-1,frame*step))*stride
      for (let joint=0,axis=0;joint<stride;joint+=7,axis+=3) callback(start+joint,axis)
    }
  }
}

let maxPosition = 0
const positionCount = meta.bones.length * 3
const minimum = axisPositions ? new Float64Array(positionCount).fill(Infinity) : undefined
const maximum = axisPositions ? new Float64Array(positionCount).fill(-Infinity) : undefined
forEachSample((i,axis)=>{
  for(let n=0;n<3;n++){
    const position=pose[i+n]
    maxPosition=Math.max(maxPosition,Math.abs(position))
    if(minimum&&maximum){
      minimum[axis+n]=Math.min(minimum[axis+n],position)
      maximum[axis+n]=Math.max(maximum[axis+n],position)
    }
  }
})
const positionStepCm = Math.max(.02,Math.ceil(maxPosition/32767*1000)/1000)
assert(positionStepCm<=.1,'Raw root track exceeds supported GASP pose precision')
const axes = minimum && maximum && {
  centerCm: Array.from(minimum, (least,index)=>(least+maximum[index])/2),
  stepCm: Array.from(minimum, (least,index)=>(maximum[index]-least)/65534),
}
assert(!axes||axes.stepCm.every(step=>step>=0&&step<=.1),'A bone axis exceeds the supported GASP pose precision')
const packed = new Int16Array(first*stride)
let cursor=0,maxTranslationErrorCm=0,maxRotationErrorDeg=0
forEachSample((index,axis)=>{
  for (let i=0;i<3;i++) {
    const component=pose[index+i]
    const center=axes?.centerCm[axis+i]??0, positionStep=axes?.stepCm[axis+i]??positionStepCm
    const quantized=positionStep>0?Math.round((component-center)/positionStep):0
    packed[cursor+i]=quantized
    maxTranslationErrorCm=Math.max(maxTranslationErrorCm,Math.abs(component-(quantized*positionStep+center)))
  }
  let dot=0,sourceLength=0,packedLength=0
  for (let i=3;i<7;i++) {
    const component=pose[index+i], quantized=Math.round(Math.max(-1,Math.min(1,component))*32767)
    packed[cursor+i]=quantized
    dot+=quantized*component
    sourceLength+=component**2
    packedLength+=quantized**2
  }
  assert(sourceLength>.9 && sourceLength<1.1 && packedLength>0,'Invalid Unreal runtime quaternion')
  const error=2*Math.acos(Math.min(1,Math.abs(dot)/Math.sqrt(sourceLength*packedLength)))*180/Math.PI
  maxRotationErrorDeg=Math.max(maxRotationErrorDeg,error)
  cursor+=7
})
assert.equal(cursor,packed.length)
await mkdir(output,{recursive:true})
const encoding={format:'i16',positionStepCm,...(axes&&{positionQuantizers:[axes]})}
await writeFile(join(output,'clips.json'),JSON.stringify({...meta,rate,clips,blendSpaces,encoding}))
await writeFile(join(output,'clips.bin'),packed)
console.log(JSON.stringify({rate,clips:clips.length,rawBytes:source.length,packedBytes:packed.byteLength,
  ...(axes?{maxPositionStepCm:Math.max(...axes.stepCm)}:{positionStepCm}),maxTranslationErrorCm,maxRotationErrorDeg}))
