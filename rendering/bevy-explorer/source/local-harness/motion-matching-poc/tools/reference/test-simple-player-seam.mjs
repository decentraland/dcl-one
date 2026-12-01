import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { transform } from 'esbuild'

const simple=[
  {key:'piece1',take:0,first:0,last:1200,rate:60},
  {key:'piece2',take:0,first:1200,last:2400,rate:60},
  {key:'other',take:1,first:2401,last:2500,rate:60},
]
const clips={simple,classic:[],ponton:[],voxell:[],sousa:[],orpan:[],emm:[],o3de:[]}
const adapter=await readFile(new URL('../../references/player-animation.ts',import.meta.url),'utf8')
const source=adapter.replace("import clips from './player-clips.ts'",'const clips='+JSON.stringify(clips))
assert.notEqual(source,adapter,'Mock bank did not replace the staged asset import')
const {code}=await transform(source,{loader:'ts',format:'esm'})
const {playerAnimation}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))

const player=playerAnimation()
const asset=key=>'assets/player/'+key+'.glb'
const sample=(frame,feedback)=>player.sample(0,frame,0,1,1,false,.1,feedback)
sample(1154)
assert.equal(player.upcoming(),undefined)
sample(1155)
assert.equal(player.upcoming(),asset('piece2'))
sample(1192)
const steady=sample(1193,{src:asset('piece1'),playbackTime:1193/60})
assert.equal(steady.playbackTime,undefined)
assert.equal(steady.speed,1)
for(let frame=1194;frame<1200;frame++){
  const near=sample(frame,{src:asset('piece1'),playbackTime:(frame-1)/60})
  assert.equal(near.src,asset('piece1'))
  assert.equal(near.playbackTime,frame/60)
  assert.equal(near.speed,0)
}
const boundary=sample(1200,{src:asset('piece1'),playbackTime:1199/60})
assert.equal(boundary.src,asset('piece2'))
assert.equal(boundary.playbackTime,0)
assert.equal(boundary.transitionSeconds,0)
assert.equal(boundary.speed,1)
sample(2399)
assert.equal(player.upcoming(),undefined,'Do not prewarm another take')
console.log('Simple piece prewarm, held seam, and shared-key handoff passed')
