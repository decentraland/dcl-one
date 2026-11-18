const fs=require('fs');const a=JSON.parse(fs.readFileSync(process.argv[2]));const b=JSON.parse(fs.readFileSync(process.argv[3]));
for(const k of Object.keys(b.scores)){const o=a.scores[k],n=b.scores[k];console.log(k,(o?.score??NaN).toFixed(2),'->',n.score.toFixed(2));}
const per=(r,mode)=>{const m={};for(const x of r.scores[mode].rows){(m[x.scenario]??=[]).push(x.nerr)};return Object.fromEntries(Object.entries(m).map(([k,v])=>[k,100*v.reduce((a,b)=>a+b,0)/v.length]))};
for(const mode of ['src/udt','src/bevy']){const o=per(a,mode),n=per(b,mode);for(const s of Object.keys(n).filter(s=>/hop3-tap|-on$/.test(s)&&/jog-W-hop3-tap|release-on/.test(s)))console.log(mode,s,(o[s]??NaN).toFixed(1),'->',n[s].toFixed(1));}
