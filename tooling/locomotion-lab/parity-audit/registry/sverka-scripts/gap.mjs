import fs from 'node:fs'; import path from 'node:path';
function walk(d){return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):e.name.endsWith('.jsonl')?[path.join(d,e.name)]:[]);}
for (const d of process.argv.slice(2)) for (const f of walk(d)) { if (f.includes('ctl-')) continue;
 let g=Infinity,n38=0,max=-Infinity;
 for (const l of fs.readFileSync(f,'utf8').split('\n')){ if(!l) continue; const r=JSON.parse(l); if(r.type!=='frame') continue; const gap=150-r.pos[0]; if(r.grounded){ if(gap<g)g=gap; if(Math.abs(gap-0.38)<0.002)n38++;}}
 console.log(path.relative(d,f), g.toFixed(3), n38);}
