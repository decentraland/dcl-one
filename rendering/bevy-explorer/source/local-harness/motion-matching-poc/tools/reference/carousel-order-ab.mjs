// Compare one reversal captured under both engine schedules. Fixed tests must deliver identical inputs.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
import {dirname,resolve} from 'node:path'

const json=async file=>JSON.parse(await readFile(file,'utf8'))
async function sample(file){
  const [header,...all]=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const frames=all.filter(v=>v.type==='frame'),dir=resolve(dirname(file),'unity',header.scenario)
  const duration=frames.at(-1).t,cursor=await json(file.replace(/\.jsonl$/,'.cursor.json'))
  const packets=await json(file.replace(/\.jsonl$/,'.worker.json'))
  const inputs=[]
  for(const [,end,n,right,forward,yaw] of packets){
    assert.equal(end-n,inputs.length,'Missing input ticks')
    for(let i=0;i<n;i++)inputs.push(JSON.stringify([right,forward,yaw]))
  }
  const source=(await readFile(resolve(dir,header.scenario+'.jsonl'),'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const fixedTicks=Math.round(duration*50),settle=Math.round(header.extra.settle*50)
  assert(inputs.length>=fixedTicks && source.length>=settle+fixedTicks,'Incomplete playable interval')
  return {scenario:header.scenario,dt:header.extra.dt_mode,cursor,inputs:inputs.slice(0,fixedTicks),
    selected:source.slice(settle,settle+fixedTicks).map(v=>v.frame)}
}
const [oldFile,newFile]=process.argv.slice(2)
assert(oldFile&&newFile,'Pass baseline and experimental movement JSONL')
const [old,current]=await Promise.all([sample(oldFile),sample(newFile)])
assert.equal(old.scenario,current.scenario)
assert.equal(old.dt,current.dt)
const n=Math.min(old.inputs.length,current.inputs.length)
const identical=(a,b)=>a.slice(0,n).filter((v,i)=>v===b[i]).length
const sharedInput=identical(old.inputs,current.inputs),sharedSourceFrame=identical(old.selected,current.selected)
const fingerprint=a=>createHash('sha256').update(JSON.stringify(a.slice(0,n))).digest('hex')
const result={scenario:current.scenario,dt:current.dt,sharedTicks:n,sharedInput,sharedSourceFrame,
  oldInputSha256:fingerprint(old.inputs),newInputSha256:fingerprint(current.inputs),
  summaries:[old,current].map(({cursor})=>({withinOneMs:cursor.withinOneMs,
    wrongCurrentClip:cursor.wrongClip,wrongPreviousClip:cursor.wrongPrevious,stock:cursor.stock,
    settledRmsMs:cursor.settledMs.rms,currentP95Ms:cursor.displayMs.p95Abs,previousP95Ms:cursor.previousDeliveryMs.p95Abs}))}
await writeFile(newFile.replace(/\.jsonl$/,'.order-ab.json'),JSON.stringify(result,null,2))
console.log(JSON.stringify(result))
if(old.dt==='fixed')assert(sharedInput===n && sharedSourceFrame===n,'Fixed A/B changed native input or selected frames')
