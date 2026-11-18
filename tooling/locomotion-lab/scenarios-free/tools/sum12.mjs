const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
import fs from 'node:fs'; import path from 'node:path';
const L=LAB;
const rd=f=>fs.readFileSync(f,'utf8').trim().split('\n').map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(x=>x&&x.type==='frame');
const find=(dirs)=>dirs.flatMap(d=>fs.existsSync(d)?fs.readdirSync(d).filter(f=>f.endsWith('.jsonl')).map(f=>path.join(d,f)):[]);
const sel=JSON.parse(fs.readFileSync(L+'/scenarios-free/select.json','utf8'));const arr=Array.isArray(sel)?sel:(sel.scenarios||Object.values(sel));
const summ=fr=>{const e=fr[fr.length-1];let maxY=-1e9,air=0,stun=0;for(const x of fr){maxY=Math.max(maxY,x.pos[1]);if(!x.grounded)air+=x.dt||0;if(x.extra?.locomotion?.stunned)stun++}return {end:e.pos,maxY,air}};
const f2=v=>v.toFixed(1);
for(const s of arr){const id=s.id;
 const b=find([`${L}/traces/free-bevy/free/${id}`,`${L}/traces/free-bevy/rep1/free/${id}`,`${L}/traces/free-bevy/rep2/free/${id}`]);
 const u=find([`${L}/traces/free-unity/${id}/unity`]);
 const row=[];for(const [k,fs_] of [['B',b],['U',u]])for(const f of fs_){const S=summ(rd(f));row.push(`${k}:${S.end.map(f2).join(',')} top${f2(S.maxY)} air${S.air.toFixed(2)}`)}
 console.log(id.padEnd(16),row.join(' | '));}
