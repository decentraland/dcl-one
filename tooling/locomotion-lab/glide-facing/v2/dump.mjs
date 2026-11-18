import fs from 'node:fs';
const [run, t0, t1, step='1'] = process.argv.slice(2);
const T = fs.readFileSync(`night/feel/out/${run}/play.jsonl`,'utf8').split('\n').filter(l=>l.startsWith('{"type":"frame"')).map(l=>JSON.parse(l));
const wrap = d => ((((d + 180) % 360) + 360) % 360) - 180;
let n=0;
for (const f of T) { if (f.t < +t0 || f.t > +t1) continue; if (n++ % +step) continue;
  const v=f.vel, hs=Math.hypot(v[0],v[2]); const hv = hs>0.3? Math.atan2(v[0],v[2])*180/Math.PI : NaN;
  const vr=f.extra.vel_requested; const hr=Math.hypot(vr[0],vr[2])>0.3? Math.atan2(vr[0],vr[2])*180/Math.PI:NaN;
  const fw=Math.sign(f.in.fwd), rt=Math.sign(f.in.right);
  const keys = fw||rt ? wrap(f.extra.cam.yaw + Math.atan2(rt,fw)*180/Math.PI) : NaN;
  const L=f.extra.locomotion;
  console.log(f.i, f.t.toFixed(3), `in ${fw},${rt}${f.in.jump?'J':''}`, 'cam', f.extra.cam.yaw.toFixed(0).padStart(5), 'keys', (isNaN(keys)?'-':keys.toFixed(0)).padStart(5),
   'vel', (isNaN(hv)?'-':hv.toFixed(0)).padStart(5), 'req', (isNaN(hr)?'-':hr.toFixed(0)).padStart(5), 'hs', hs.toFixed(2), 'vy', v[1].toFixed(2), 'yaw', f.yaw_avatar.toFixed(1).padStart(7),
   'y-v', (isNaN(hv)?'-':wrap(f.yaw_avatar-hv).toFixed(0)).padStart(5), L.glide, L.gait, f.grounded?'G':'A', 'tick', f.extra.scene_tick, f.extra.scene_redispatch?'R':'', f.extra.scene_reply_frames??'');
}
