import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

// Reproduce an in-place rebake between two captures without touching the live scene.
const fixture=await mkdtemp(join(tmpdir(),'mm-capture-bank-'))
const local=join(fixture,'.local'),scene=join(local,'references-scene')
const source=join(fixture,'tools/reference/capture-bank.mjs')
try{
  for(const sub of ['tools/reference','.local/references-scene/assets/player','.local/references-scene/bin',
    '.local/references-scene/src','.local/references-scene/data','.local/o3de-native/parity','.local/o3de-port-data'])await mkdir(join(fixture,sub),{recursive:true})
  await copyFile(new URL('./capture-bank.mjs',import.meta.url),source)
  const {captureBanks,analysisBank}=await import(pathToFileURL(source).href)
  const scenario='test-turn',key='mm_o3de_0_0'
  async function capture(version){
    const piece={key,take:0,first:0,last:version*60,rate:30}
    await writeFile(join(scene,'src/player-clips.ts'),'export default '+JSON.stringify({o3de:[piece]}))
    const chunks=['meta.json','features.bin','poses.bin'].map(name=>({name:'o3de/'+name,base:name.split('.')[0],chunks:1}))
    await writeFile(join(scene,'src/reference-assets.ts'),'export default '+JSON.stringify(chunks))
    await writeFile(join(local,'o3de-port-data/manifest.json'),JSON.stringify({source:'test',revision:'fixture'}))
    for(const src of chunks.slice(1))await writeFile(join(scene,'data',src.base+'-0.bin'),src.name+' '+version)
    await writeFile(join(scene,'src/o3de-bind.ts'),'export const rest = '+JSON.stringify({scale:version}))
    await writeFile(join(scene,'data/meta-0.bin'),JSON.stringify({clips:[{count:version*10}]}))
    await writeFile(join(scene,'assets/player',key+'.glb'),'mesh '+version)
    await writeFile(join(scene,'bin/game.js'),'bundle '+version)
    await writeFile(join(local,'o3de-native/parity',scenario+'.csv'),'oracle '+version)
    const gameHash=createHash('sha256').update('bundle '+version).digest('hex')
    return {scenario,extra:{reference_capture:await captureBanks(gameHash)('o3de',scenario)}}
  }
  const a=await capture(1),b=await capture(2)
  const before=await analysisBank(a,'o3de'),after=await analysisBank(b,'o3de')
  assert.notEqual(a.extra.reference_capture.bank,b.extra.reference_capture.bank)
  assert.deepEqual([before.pieces[0].last,before.meta.clips[0].count,before.scale,before.native.toString()],[60,10,1,'oracle 1'])
  assert.deepEqual([after.pieces[0].last,after.meta.clips[0].count,after.scale,after.native.toString()],[120,20,2,'oracle 2'])
  assert.equal(await readFile(join(local,'capture-banks',before.assets[key]+'.glb'),'utf8'),'mesh 1')
  await writeFile(join(local,'capture-banks',a.extra.reference_capture.native+'.trace'),'corrupt')
  await assert.rejects(analysisBank(a,'o3de'),/Damaged capture object/)
  console.log('Recorded bank, calibration, mesh and oracle survived a rebake; corrupt fixture rejected.')
}finally{
  assert.equal(dirname(resolve(fixture)),resolve(tmpdir()))
  assert(basename(fixture).startsWith('mm-capture-bank-'))
  await rm(fixture,{recursive:true,force:true})
}
