const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node side.mjs <id> [step=0.05] [t0] [t1]: Bevy r1/r2 and Unity r1/r2 frames side by side (scenario t)
import fs from 'node:fs'; import path from 'node:path';
const L=LAB;
const [id,step=0.05,t0=0,t1=1e9]=process.argv.slice(2);
const rd=f=>fs.readFileSync(f,'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(x=>x.type==='frame');
const ls=d=>fs.existsSync(d)?fs.readdirSync(d).filter(f=>f.endsWith('.jsonl')).sort().map(f=>path.join(d,f)):[];
const runs=[...[`free`,`rep1/free`,`rep2/free`].flatMap(d=>ls(`${L}/traces/free-bevy/${d}/${id}`)).map(f=>['B',rd(f)]),...ls(`${L}/traces/free-unity/${id}/unity`).map(f=>['U',rd(f)])];
const at=(fr,t)=>{let k=0;while(k+1<fr.length&&fr[k+1].t<=t+1e-6)k++;return fr[k]};
const f2=v=>v.toFixed(2);
const fmt=(c,f)=>{const x=f.extra||{},lo=x.locomotion||{};const k=`${Math.sign(Math.round(f.in.fwd))},${Math.sign(Math.round(f.in.right))}${f.in.sprint?'S':''}${f.in.walk?'w':''}${f.in.jump?'J':''}`;
 let s=`${c} ${f.pos.map(f2).join(',')} v${f.vel.map(v=>v.toFixed(1)).join(',')} ${f.grounded?'g':'-'} jc${x.jump_count??lo.jump_count??'?'} ${k}`;
 if(c==='U') s+=` gy${(x.vel_gravity_y??0).toFixed(1)}${x.jump_triggered?' JT':''} ext${(x.vel_external||[]).map(v=>v.toFixed(1)).join(',')} ${x.glide??''}`;
 else s+=`${lo.sliding?' SL':''}${lo.stunned?' ST':''} ${lo.glide??''}`;
 return s};
for(let t=+t0;t<=+t1+1e-9;t+=+step){const row=runs.map(([c,fr])=>fr[fr.length-1].t>=t-0.02?fmt(c,at(fr,t)):'');console.log(t.toFixed(2).padStart(5),'|',row.join(' | '))}
