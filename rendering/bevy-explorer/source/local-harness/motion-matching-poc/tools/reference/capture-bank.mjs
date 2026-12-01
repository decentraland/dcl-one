import assert from 'node:assert/strict'
import { createHash,randomUUID } from 'node:crypto'
import { access,mkdir,readFile,rename,unlink,writeFile } from 'node:fs/promises'
import { join,resolve } from 'node:path'

const local=resolve(import.meta.dirname,'../../.local')
const store=join(local,'capture-banks')
const hash=data=>createHash('sha256').update(data).digest('hex')
const objectPath=(digest,ext)=>{
  assert(/^[a-f0-9]{64}$/.test(digest),'Invalid capture object digest')
  return join(store,digest+'.'+ext)
}
async function save(data,ext){
  const digest=hash(data), dest=objectPath(digest,ext)
  try { await access(dest); return digest } catch(e){ if(e.code!=='ENOENT')throw e }
  const tmp=dest+'.'+randomUUID()+'.tmp'
  await writeFile(tmp,data,{flag:'wx'})
  try {
    // Publish the completed file atomically, including concurrent captures of the same bank.
    await rename(tmp,dest)
  } catch(e){
    await unlink(tmp)
    if(!['EEXIST','EPERM','EACCES'].includes(e.code))throw e
    await readObject(digest,ext)
  }
  return digest
}
async function readObject(digest,ext){
  const bytes=await readFile(objectPath(digest,ext))
  assert.equal(hash(bytes),digest,'Damaged capture object')
  return bytes
}
const nativeSource=(mode,scenario)=>{
  assert(/^[\w.-]+$/.test(scenario))
  if(mode==='simple'||mode==='classic')return join(local,'cpp-native',mode,scenario+'.json')
  return ({sousa:join(local,'sousa-reference','flat-'+scenario+'.jsonl'),ponton:join(local,'ponton-parity',scenario,'trace.json'),
    carousel:join(local,'carousel-traces',scenario+'.jsonl'),emm:join(local,'emm-parity',scenario,'trace.json'),
    voxell:join(local,'voxell-parity',scenario,'trace.json'),
    o3de:join(local,'o3de-native/parity',scenario+'.csv'),orpan:join(local,'orpan-port',scenario+'.json')})[mode]
}
const keyFor=mode=>mode==='carousel'?'classic':mode
async function tsJSON(file,prefix){
  const line=(await readFile(file,'utf8')).split(/\r?\n/).find(s=>s.startsWith(prefix))
  assert(line,'Missing '+prefix+' in '+file)
  return JSON.parse(line.slice(prefix.length))
}
const assetName={sousa:'sousa/samples.json',o3de:'o3de/meta.json',carousel:'carousel/meta.json',voxell:'voxell.json',
  itsashn:'itsashn/itsashn.json'}
function calibration(meta){return {clips:meta.clips,rate:meta.rate,fixedDt:meta.fixedDt,loopable:meta.pose_data?.loopables}}
async function stageBank(mode,gameHash,sceneName){
  const scene=join(local,sceneName),src=join(scene,'src')
  assert.equal(hash(await readFile(join(scene,'bin/game.js'))),gameHash,'Scene was rebuilt during capture')
  const all=await tsJSON(join(src,'player-clips.ts'),'export default ')
  const pieces=mode==='learned'?[]:all[keyFor(mode)]
  assert(Array.isArray(pieces),'No staged bank for '+mode)
  const assets={}
  for(const piece of pieces)for(const key of [piece.key,piece.alternate].filter(Boolean))
    assets[key]=await save(await readFile(join(scene,'assets/player',key+'.glb')),'glb')
  let meta={},runtime
  if(assetName[mode]){
    const files=await tsJSON(join(src,'reference-assets.ts'),'export default ')
    const staged=async name=>{
      const {base,chunks}=files.find(f=>f.name===name)
      const data=await Promise.all(Array.from({length:chunks},(_,i)=>readFile(join(scene,'data',base+'-'+i+'.bin'))))
      return Buffer.concat(data)
    }
    const metadata=await staged(assetName[mode])
    meta=calibration(JSON.parse(metadata))
    if(mode==='voxell')runtime={database:hash(metadata)}
    if(mode==='itsashn')runtime={meta:hash(metadata),poses:hash(await staged('itsashn/itsashn.bin')),
      rig:hash(await readFile(join(scene,'assets/ItsAshn.glb')))}
    if(mode==='o3de'){
      const {source,revision}=JSON.parse(await readFile(join(local,'o3de-port-data/manifest.json'),'utf8'))
      runtime={source,revision,meta:hash(metadata),features:hash(await staged('o3de/features.bin')),
        poses:hash(await staged('o3de/poses.bin'))}
    }
  }
  if(mode==='simple'||mode==='classic'){
    const prefix=mode==='simple'?'simple':'holden'
    const files=await tsJSON(join(src,'reference-assets.ts'),'export default ')
    const selected=files.filter(f=>mode==='simple'?f.name==='simple.db':f.name.startsWith('resources/'))
    assert.equal(selected.length,mode==='simple'?1:4)
    runtime={sdkModule:hash(await readFile(join(src,prefix+'-core.mjs')))}
    for(const {name,base,chunks} of selected){
      const digest=createHash('sha256')
      for(let i=0;i<chunks;i++)digest.update(await readFile(join(scene,'data',base+'-'+i+'.bin')))
      runtime[name]=digest.digest('hex')
    }
  }
  const restIndex={simple:0,classic:1,learned:1,carousel:1,ponton:2,voxell:3}[mode]
  const rest=restIndex!==undefined?
    (await tsJSON(join(src,'dcl-bind.ts'),'export const rests = '))[restIndex]:
    await tsJSON(join(src,mode+'-bind.ts'),'export const rest = ')
  if(mode==='ponton'){
    const target=await tsJSON(join(src,'dcl-bind.ts'),'export const joints = ')
    const joe=await tsJSON(join(src,'joe-bind.ts'),'export default ')
    const length=bones=>['LeftLeg','LeftFoot'].reduce((sum,s)=>sum+Math.hypot(...bones.find(b=>b.name.endsWith(s)).offset),0)
    meta.joeLegScale=length(target)/length(joe)
  }
  const core=mode==='orpan'?await save(await readFile(join(local,'orpan-port/native.mjs')),'mjs'):undefined
  return save(JSON.stringify({format:1,mode,pieces,assets,meta,scale:rest.scale,core,runtime}),'json')
}
export function captureBanks(gameHash,sceneName='references-scene'){
  const selected=new Map()
  return async (mode,scenario)=>{
    await mkdir(store,{recursive:true})
    if(!selected.has(mode))selected.set(mode,await stageBank(mode,gameHash,sceneName))
    const file=nativeSource(mode,scenario)
    let native
    if(file){
      try { native=await save(await readFile(file),'trace') }
      catch(e){ if(e.code!=='ENOENT')throw e }
    }
    return {format:1,mode,gameHash,bank:selected.get(mode),native}
  }
}

export async function analysisBank(header,mode,{nativeRequired=true}={}){
  const pin=header.extra?.reference_capture
  if(pin){
    assert.equal(pin.format,1);assert.equal(pin.mode,mode)
    const bank=JSON.parse(await readObject(pin.bank,'json'))
    assert.equal(bank.format,1);assert.equal(bank.mode,mode)
    if(nativeRequired) assert(pin.native,'This capture has no native fixture for '+header.scenario)
    const native=pin.native && await readObject(pin.native,'trace')
    if(bank.core)await readObject(bank.core,'mjs')
    return {...bank,native,core:bank.core && objectPath(bank.core,'mjs')}
  }
  console.warn('[legacy/unpinned] '+mode+' '+header.scenario+' uses the current local analysis bank')
  const name=keyFor(mode)
  const pieces=['o3de','emm'].includes(mode)?JSON.parse(await readFile(join(local,mode+'-port-data/player-clips.json'))):
    JSON.parse(await readFile(join(local,'player-clips/manifest.json')))[name]
  const metaFile={sousa:'sousa-port-data/samples.json',o3de:'o3de-port-data/meta.json',carousel:'carousel-data/meta.json',
    voxell:'voxell-upstream/assets/motion_data/motion_data.json'}[mode]
  const meta=metaFile?calibration(JSON.parse(await readFile(join(local,metaFile)))):{}
  return {pieces,meta,native:await readFile(nativeSource(mode,header.scenario)),core:join(local,'orpan-port/native.mjs')}
}
