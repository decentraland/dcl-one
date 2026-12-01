// OrpanAp's built-in CC0 playground. Keep simulation functions verbatim and
// build its procedural corpus and search tree offline, outside the SDK worker.
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const local = resolve(import.meta.dirname, '../../.local')
const folder = resolve(local, 'orpan-port')
const html = (await readFile(resolve(local,'orpan-upstream/index.html'),'utf8')).replaceAll('\r\n','\n')
const hash = createHash('sha256').update(html).digest('hex')
if (hash!=='815954ae4f96723ea694a0f0922a0143a20635941b6a8ee5c3da2de933339902') throw Error('Unverified revision of OrpanAp playground')
const section = (start, end) => {
  const a = html.indexOf(start), b = html.indexOf(end, a + start.length)
  if (a < 0 || b < 0) throw Error('Missing upstream section ' + start)
  return html.slice(a,b)
}
const parameters = section('const P = {','// ---------- UI')
const common = section('const canon =','// ---------- Mixamo-style')
const controller = section('function ctrlTargets(', 'function useBuiltin(')
const search = section('function buildDB()', '// ==CORE END==')
const controls = `let stick = {m:0, d:[0,0]}, running = false, turning = 0
const input = () => stick, run = () => running, turnIn = () => turning
const setInput = (x,z,fast,turn=0) => {
  const n = Math.hypot(x,z)
  stick = {m:Math.min(1,n),d:n ? [x/n,z/n] : [0,0]}
  running = fast
  turning = turn
}`
await mkdir(folder,{recursive:true})
const native = parameters + common + section('function finish(', '// ---------- Trajectory controller') +
  controller + section('function useBuiltin(', '// ==CORE END==')
const buildSource = `export function native() {
  const $ = () => ({}), setTimeout = fn => fn(), onData = () => {}, bind = () => {}
  ${controls}
  ${native}
  useBuiltin()
  return {S, R, KD, SYN, P, sim, setInput}
}`
await writeFile(resolve(folder,'native.mjs'),buildSource)
const { native: createNative } = await import(pathToFileURL(resolve(folder,'native.mjs')))
const { S, KD, SYN } = createNative()
const arrays = [], binary = []
let offset = 0
function group(object, keys) {
  const fields = {}
  for (const key of keys) {
    const value = object[key]
    if (!ArrayBuffer.isView(value)) { fields[key] = value; continue }
    const padding = (4-offset%4)%4
    binary.push(Buffer.alloc(padding))
    offset += padding
    arrays.push([key,offset,value.length,value.constructor.name])
    binary.push(Buffer.from(value.buffer,value.byteOffset,value.byteLength))
    offset += value.byteLength
  }
  return fields
}
const mannequin=JSON.parse(section('const MSEG = [',']; // [from,to,radius,colour]').slice('const MSEG = '.length).trimEnd().replace(/,$/,'')+']')
const meta = {hash, SYN, mannequin, source:group(S,['nb','N','fps','D','names','names2','idle','g','sd','P','Q','F','th','ci','mean','valid','idleOf']),
  tree:group(KD,['idx','dim','val','leaf','built']), arrays}
const output = resolve(folder,'database.bin')
await writeFile(output,Buffer.concat(binary))
await writeFile(resolve(folder,'meta.json'),JSON.stringify(meta))
// Restore the original search state on each F reset, including idle RNG.
const runtime = `export function orpanCore(meta, data) {
  ${parameters}
  ${common}
  ${controls}
  ${controller}
  ${search}
  Object.assign(S,meta.source)
  Object.assign(KD,meta.tree)
  const types = {Float32Array,Int32Array,Int8Array,Uint8Array}
  for (const [key,offset,count,type] of meta.arrays)
    (['idx','dim','val'].includes(key) ? KD : S)[key] = new types[type](data.buffer,data.byteOffset+offset,count)
  const initialIdle = {...IDLE}
  function restart() {
    Object.assign(IDLE,initialIdle,{cands:[],used:[]})
    for (const key of Object.keys(R)) delete R[key]
    setInput(0,0,false)
    reset()
  }
  restart()
  return {S,R,P,sim,ctrlPredict,setInput,restart}
}`
await writeFile(resolve(folder,'orpan-core.mjs'),runtime)
console.log(JSON.stringify({frames:S.N, clips:S.names2.length, bones:S.nb, bytes:offset, hash}))
