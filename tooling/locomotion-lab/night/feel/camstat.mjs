import fs from 'node:fs';
for (const f of process.argv.slice(2)) {
  const fr = fs.readFileSync(f,'utf8').split('\n').filter(l=>l.startsWith('{"type":"frame"')).map(l=>JSON.parse(l));
  const dts = fr.map(x=>x.dt).sort((a,b)=>a-b), q=p=>dts[Math.floor(p*(dts.length-1))];
  let spikes=0, rev=0, posJump=0, moving=0, late=0, redis=0, avJ=0;
  const wrap=d=>((d+540)%360)-180;
  for (let i=2;i<fr.length;i++){
    const a=fr[i-2],b=fr[i-1],c=fr[i];
    const d1=wrap(b.extra.cam.yaw-a.extra.cam.yaw), d2=wrap(c.extra.cam.yaw-b.extra.cam.yaw);
    if (Math.abs(d1)>1.5 && Math.abs(d2)>1.5 && Math.sign(d1)!==Math.sign(d2)) rev++;
    const sp=Math.hypot(c.pos[0]-b.pos[0],c.pos[2]-b.pos[2])/c.dt; if (sp>14) posJump++;
    if (Math.abs(wrap(c.yaw_avatar-b.yaw_avatar))>30) avJ++;
    const mv=Math.abs(c.in.fwd)+Math.abs(c.in.right)>0||c.in.jump; if(mv){moving++; if(c.extra.scene_reply_late) late++; if(c.extra.scene_redispatch) redis++;}
  }
  console.log(f.split('/').slice(-2,-1)[0], `frames ${fr.length} dt p50 ${(q(.5)*1e3).toFixed(1)} p95 ${(q(.95)*1e3).toFixed(1)} p99 ${(q(.99)*1e3).toFixed(1)} >33ms ${fr.filter(x=>x.dt>0.033).length} | camYawReversals ${rev} | posJump>14m/s ${posJump} avatarYaw>30° ${avJ} | moving ${moving} lateReply ${(100*late/moving).toFixed(1)}% redispatch ${redis}`);
}
