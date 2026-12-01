// Resolve the actual captured player's skin and footwear for offline sole measurements.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {dirname,resolve} from 'node:path'

const capture=resolve(process.argv[2]),outFile=capture.replace(/\.jsonl$/,'.footwear.json')
assert(outFile!==capture,'Pass a recorded .jsonl capture')
const {body,wearables}=JSON.parse(await readFile(capture.replace(/\.jsonl$/,'.outfit.json')))
const data=resolve(import.meta.dirname,'../../.local/capture-banks')
const origin='https://peer.decentraland.org/content'
async function get(path,options){
  const result=await fetch(origin+path,options)
  if(!result.ok)throw Error(result.status+' '+path)
  return result
}
const entities=await (await get('/entities/active',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({pointers:[body,...wearables]})})).json()
const shape=entities.find(e=>e.metadata?.id?.toLowerCase()===body.toLowerCase())
const footwear=entities.filter(e=>e.metadata?.data?.category==='feet')
assert(shape && footwear.length===1,'Expected a body shape and one explicitly equipped footwear wearable')
await mkdir(data,{recursive:true})
async function pin(entity){
  const rep=entity.metadata.data.representations.find(r=>r.bodyShapes.some(v=>v.toLowerCase()===body.toLowerCase()))
  assert(rep && /\.glb$/i.test(rep.mainFile),'Expected a GLB representation')
  const item=entity.content.find(f=>f.file===rep.mainFile)
  assert(item && /^[a-zA-Z0-9]+$/.test(item.hash),'Invalid content identifier')
  const bytes=Buffer.from(await (await get('/contents/'+item.hash)).arrayBuffer())
  assert.equal(bytes.toString('ascii',0,4),'glTF')
  const sha256=createHash('sha256').update(bytes).digest('hex')
  await writeFile(resolve(data,sha256+'.glb'),bytes)
  return {urn:entity.metadata.id,cid:item.hash,sha256}
}
const [bodyAsset,shoeAsset]=await Promise.all([pin(shape),pin(footwear[0])])
await writeFile(outFile,JSON.stringify({body:bodyAsset,shoes:shoeAsset},null,2))
console.log(shoeAsset.urn+' · '+dirname(outFile))
