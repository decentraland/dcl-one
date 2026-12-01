// Run the author's browser renderer, advancing its original RAF callback on the LOCOMOTION clock.
import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {prepareOrpanBrowser} from './prepare-orpan-browser.mjs'

const local=resolve(import.meta.dirname,'../../.local'), dest=resolve(local,'orpan-render')
const checkout=process.argv[2]
assert(checkout,'Pass the DCL checkout with the LOCOMOTION browser driver')
const {launch}=await import(pathToFileURL(resolve(checkout,'.agent-work/locomotion/bevy-drive/driver-ext.mjs')))
const {page,digest}=await prepareOrpanBrowser(dest)
for(const id of ['turn180-full-run-W','orpan-turn-in-place']){
  const fixture=id.startsWith('orpan')?resolve(import.meta.dirname,id+'.json'):
    resolve(checkout,'.agent-work/locomotion/scenarios-anim-h',id+'__fps60.json')
  const scenario=JSON.parse(await readFile(fixture))
  const driver=await launch({url:pathToFileURL(page).href,headless:true,windowSize:[900,760]})
  async function evaluate(expression){
    const reply=await driver.pageSend('Runtime.evaluate',{expression,returnByValue:true})
    if(reply.exceptionDetails)throw Error(reply.exceptionDetails.exception?.description??reply.exceptionDetails.text)
    return reply.result.value
  }
  try{
    const start=Date.now()
    while(!await evaluate('typeof S!=="undefined" && S.N>0 && !!R.disp')){
      if(Date.now()-start>25000)throw Error('Original WebGL playground failed to initialise: '+JSON.stringify(driver.consoleMessages().slice(-4)))
      await new Promise(r=>setTimeout(r,200))
    }
    await evaluate('C.mode="orbit"; C.yaw=0; C.dist=4.5; last=0; true')
    const clip=await evaluate('(()=>{const r=document.querySelector("#c").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1}})()')
    const samples=id==='orpan-turn-in-place'?[89,105,124,151,181,207,225,252]:[88,92,98,103,112,125]
    const table=[], snapshots=[]
    let event=0
    for(let i=-60;i<=samples.at(-1);i++){
      while(event+1<scenario.events.length && scenario.events[event+1].t<=i/60)event++
      const e=i>=0?scenario.events[event]:{}
      const keys=[e.sprint&&'ShiftLeft',e.turn>0&&'KeyQ',e.turn<0&&'KeyE',e.fwd>0&&'KeyW',e.fwd<0&&'KeyS',
        e.right>0&&'KeyD',e.right<0&&'KeyA'].filter(Boolean)
      const row=await evaluate('keys.clear();'+keys.map(k=>'keys.add('+JSON.stringify(k)+');').join('')+
        'last=0; tick(1000/60); [R.cf+R.ph,R.disp[52],R.disp[64],S.th[R.cf]+R.yaw-Math.PI]')
      if(i>=0)table.push(row)
      if(samples.includes(i)){
        const file=id+'-'+i+'.png'
        const {data}=await driver.pageSend('Page.captureScreenshot',{format:'png',clip})
        await writeFile(resolve(dest,file),Buffer.from(data,'base64'))
        snapshots.push({tick:i,file})
      }
    }
    await writeFile(resolve(dest,id+'.json'),JSON.stringify({digest,snapshots,frames:table}))
    const oracle=JSON.parse(await readFile(resolve(local,'orpan-port',id+'.json')))
    const max=Math.max(...table.map((r,i)=>Math.abs(r[0]-oracle[i].frame)))
    console.log(id,table.length,'original WebGL frames; max phase delta',max)
    assert(max<.001,'WebGL demo and extracted oracle selected different phases')
  }finally{await driver.close()}
}
