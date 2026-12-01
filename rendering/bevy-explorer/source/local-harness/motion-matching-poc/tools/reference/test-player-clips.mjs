import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const scene=resolve(import.meta.dirname,'../../.local',process.env.MM_REFERENCE_SCENE || 'references-scene')
const manifest=JSON.parse((await readFile(resolve(scene,'src/player-clips.ts'),'utf8')).split('export default ')[1])
const output=await build({entryPoints:[resolve(scene,'src/player-animation.ts')],bundle:true,write:false,format:'esm'})
const { playerAnimation }=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const player=playerAnimation()
for(const [mode,name] of ['simple','classic',null,'ponton','voxell','sousa','orpan','classic','emm','o3de'].entries()){
  if(!name){ assert.equal(player.sample(mode,0,0,0,1,true,.1),undefined); continue }
  const bank=manifest[name]
  let totalBytes=0
  for(const piece of bank){
    const bytes=await readFile(resolve(scene,'assets/player',piece.key+'.glb'))
    totalBytes+=bytes.length
    const end=20+bytes.readUInt32LE(12)
    const gltf=JSON.parse(bytes.subarray(20,end))
    assert.equal(gltf.animations.length,1)
    assert.equal(gltf.nodes[0].name,'Armature')
    const channels=gltf.animations[0].channels
    assert.equal(channels.length,23)
    assert(channels.every(c=>gltf.nodes[c.target.node].name.startsWith('Avatar_')))
    const duration=gltf.accessors[0].max[0]
    assert(Math.abs(duration-(piece.last-piece.first)/piece.rate)<.00001)
    const base=bank.find(p=>p.take===piece.take).first
    // Enter at a nonzero phase, continue normally, then jump within the same take.
    player.reset()
    const sample=(f,selection,feedback)=>player.sample(mode,mode>=4 && mode<=5?piece.take:f,(f-base)/piece.rate,selection,1,false,.1,feedback)
    const middle=Math.floor((piece.first+piece.last)/2)
    const first=sample(middle,0)
    assert(first.src.endsWith(piece.key+'.glb'))
    assert(Math.abs(first.playbackTime-(middle-piece.first)/piece.rate)<.00001)
    assert.notEqual(sample(middle+1,0).playbackTime,undefined)
    assert.equal(sample(middle+2,0,{src:first.src,playbackTime:first.playbackTime+1/piece.rate}).playbackTime,undefined)
    const recovered=player.sample(mode,mode>=4 && mode<=5?piece.take:middle+2,(middle+2-base)/piece.rate,0,1,false,.1,
      {src:first.src,playbackTime:0})
    if (first.playbackTime > .1) assert(Math.abs(recovered.playbackTime-(middle+2-piece.first)/piece.rate)<.00001)
    const jumped=sample(piece.first+1,1)
    assert.notEqual(jumped.playbackTime,undefined)
    if(piece.alternate) {
      assert(jumped.src.endsWith(piece.alternate+'.glb'))
      const second=await readFile(resolve(scene,'assets/player',piece.alternate+'.glb'))
      const secondEnd=20+second.readUInt32LE(12)
      assert.equal(JSON.parse(second.subarray(20,secondEnd)).animations[0].name,piece.alternate+'_Avatar')
      assert(bytes.subarray(end).equals(second.subarray(secondEnd)),'Second cursor must use the identical pose data')
      assert.equal(sample(piece.first+2,1).src,jumped.src)
      assert.equal(sample(middle,2).src,first.src)
      totalBytes+=second.length
    }
  }
  console.log(name,(bank.length+bank.filter(piece=>piece.alternate).length)+' GLBs',totalBytes+' bytes')
}
