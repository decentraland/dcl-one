import fs from 'node:fs';
const wrap = d => ((((d + 180) % 360) + 360) % 360) - 180;
for (const [run,t0,t1] of [['e-glide',5.6,9.1],['e-glide',11.0,15.3],['e-glide',17.0,22.3],['r5-02',0,200]]) {
  const T = fs.readFileSync(`night/feel/out/${run}/play.jsonl`,'utf8').split('\n').filter(l=>l.startsWith('{"type":"frame"')).map(l=>JSON.parse(l)).filter(f=>f.t>=t0&&f.t<=t1&&f.extra.locomotion.glide==='gliding');
  // rate over 0.1s windows
  const r=[], hs=[]; let keyTurn=0, velTurn=0, yawTurn=0;
  for (let i=6;i<T.length;i++){const a=T[i-6],b=T[i]; if(b.i-a.i!==6) continue; const h=f=>Math.atan2(f.vel[0],f.vel[2])*180/Math.PI;
    if(Math.hypot(a.vel[0],a.vel[2])<0.5||Math.hypot(b.vel[0],b.vel[2])<0.5) continue; r.push(Math.abs(wrap(h(b)-h(a)))/(b.t-a.t)); }
  for (const f of T) hs.push(Math.hypot(f.vel[0],f.vel[2]));
  r.sort((x,y)=>x-y); hs.sort((x,y)=>x-y); const q=(a,p)=>a[Math.floor(p*(a.length-1))]?.toFixed(1);
  console.log(run,t0,t1,'n',T.length,'vel heading rate deg/s p50',q(r,.5),'p90',q(r,.9),'p99',q(r,.99),'max',q(r,1),'| hspeed p10',q(hs,.1),'p50',q(hs,.5),'min',q(hs,0));
}
