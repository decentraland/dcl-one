import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { prepareOrpanBrowser } from './prepare-orpan-browser.mjs'

export async function recordOrpanRig(folder, checkout, packets, settle, pictureTicks = []) {
  assert(checkout, 'Pass the DCL checkout for the original OrpanAp browser driver')
  assert(packets.length && Number.isFinite(settle) && settle>=0,'Missing OrpanAp replay timeline')
  const { launch }=await import(pathToFileURL(resolve(checkout,'.agent-work/locomotion/bevy-drive/driver-ext.mjs')).href)
  const { page,digest }=await prepareOrpanBrowser(resolve(folder,'browser'))
  const nativePath=resolve(folder,'native-rig.json')
  const replayPath=resolve(folder,'actual-input.json')
  const replay=packets.map(([,end,steps,x,z,run,,,,,,,turn])=>({end,steps,x,z,run:Boolean(run),turn:turn??0}))
  let last=0
  for (const {end,steps,x,z,turn} of replay) {
    assert(steps>0 && end===last+steps, 'Discontinuous OrpanAp input capture')
    assert([x,z,turn].every(Number.isFinite) && [-1,0,1].includes(turn), 'Invalid OrpanAp input')
    last=end
  }
  await writeFile(replayPath,JSON.stringify({settle,fps:60,replay}))
  const driver=await launch({url:pathToFileURL(page).href,headless:true,windowSize:[760,560]})
  const evaluate=async expression=>{
    const reply=await driver.pageSend('Runtime.evaluate',{expression,returnByValue:true})
    if(reply.exceptionDetails)throw Error(reply.exceptionDetails.exception?.description??reply.exceptionDetails.text)
    return reply.result.value
  }
  try {
    const started=Date.now()
    while(!await evaluate('typeof S!=="undefined" && S.N>0 && !!R.disp && mMesh.length===MSEG.length')) {
      if(Date.now()-started>25000)
        throw Error('OrpanAp WebGL playground failed to initialise: '+JSON.stringify(driver.consoleMessages().slice(-4)))
      await new Promise(done=>setTimeout(done,200))
    }
    const initial=await evaluate(`(() => {
      C.mode = 'orbit';
      C.yaw = 0;
      C.dist = 4.5;
      document.getElementById('showMann').checked = true;
      let move = {m:0,d:[0,0]};
      // Bypass only keyboard/camera translation, using the world stick that
      // the Bevy worker actually consumed, including analogue diagonals.
      input = () => move;
      keys.clear();
      for(let i=0;i<${Math.round(settle*60)};i++) sim(1/60);
      const capture = (name, mesh) => [name, ...mesh.position.toArray(), ...mesh.quaternion.toArray()];
      window.__rigReplay = ({end,steps,x,z,run,turn}) => {
        const magnitude = Math.hypot(x,z);
        move = magnitude ? {m:Math.min(1,magnitude),d:[x/magnitude,z/magnitude]} : {m:0,d:[0,0]};
        keys.clear();
        if (run) keys.add('ShiftLeft');
        if (turn>0) keys.add('KeyQ');
        if (turn<0) keys.add('KeyE');
        for(let i=1;i<steps;i++) sim(1/60);
        last=0;
        tick(1000/60);
        const root=[R.disp[0],R.disp[2]];
        return {tick:end,root,yawRad:S.th[R.cf]+R.yaw,selection:R.cf+R.ph,sourceClip:S.ci[R.cf],
          joints:[capture('Hips',mHips), ...mMesh.flatMap(({c,sp},i)=>[
            capture('Segment '+i,c), capture('Joint '+i,sp)])]};
      };
      return {root:[R.disp[0],R.disp[2]],yawRad:S.th[R.cf]+R.yaw};
    })()`)
    let start=0
    const rows=[]
    const pictures=new Set(pictureTicks)
    for(const [i,packet] of replay.entries()) {
      const picture=pictures.has(packet.end)
      if (!picture && i!==replay.length-1) continue
      rows.push(...await evaluate(`${JSON.stringify(replay.slice(start,i+1))}.map(window.__rigReplay)`))
      start=i+1
      if (picture) {
        const clip=await evaluate(`(() => { const r=document.querySelector('#c').getBoundingClientRect();
          return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1}; })()`)
        const screenshot=await driver.pageSend('Page.captureScreenshot',{format:'png',clip})
        await writeFile(resolve(folder,'tick-'+packet.end+'.png'),Buffer.from(screenshot.data,'base64'))
      }
    }
    assert.equal(rows.length,replay.length,'Incomplete native OrpanAp mesh trace')
    await writeFile(nativePath,JSON.stringify({digest,initial,rows}))
    return {nativePath,replayPath,initial,rows}
  } finally { await driver.close() }
}
