import fs from 'node:fs';
const f=process.argv[2]; const fr=fs.readFileSync(f,'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(r=>r.type==='frame');
let k=fr.findIndex(r=>r.in.fwd<0); const out=[];
for (let i=Math.max(0,k-3);i<Math.min(fr.length,k+16);i++){const r=fr[i]; const vr=r.extra?.vel_requested; out.push(`${r.i} t${r.t.toFixed(3)} fwd${r.in.fwd} vz ${r.vel[2].toFixed(2)} req ${vr?vr[2].toFixed(2):'-'} dz ${i>0?((r.pos[2]-fr[i-1].pos[2])/r.dt).toFixed(2):''} tick ${r.extra?.scene_tick??''} yaw ${r.yaw_avatar.toFixed(0)}`);}
console.log(f.split('/').slice(-3).join('/')); console.log(out.join('\n'));
