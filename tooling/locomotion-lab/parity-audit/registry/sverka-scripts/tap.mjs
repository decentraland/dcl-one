import fs from 'node:fs';
for (const f of process.argv.slice(2)) { const L=fs.readFileSync(f,'utf8').split('\n').filter(Boolean).map(JSON.parse);
 const h=L.find(r=>r.type==='header'); const fr=L.filter(r=>r.type==='frame');
 const k=fr.findIndex(r=>r.in.right>0); let rel=fr.findIndex((r,i)=>i>k&&r.in.right===0);
 // heading of motion at release
 const hd=r=>Math.atan2(r.vel[0],r.vel[2])*180/Math.PI;
 const at=fr[rel]; const last=fr[fr.length-1];
 const v=(h.client_version.match(/-([0-9a-f]{9})/)||[,'unity'])[1];
 let maxYaw=Math.max(...fr.map(r=>r.yaw_avatar));
 console.log(f.split(/[\/]/).slice(-3).join('/'), v, 'press', fr[k]?.t.toFixed(2), 'release', at?.t.toFixed(2), 'yawAtRel', at?.yaw_avatar.toFixed(1), 'headAtRel', (at&&rel>0)?hd(fr[rel-1]).toFixed(1):'-', 'yawEnd', last.yaw_avatar.toFixed(1), 'maxYaw', maxYaw.toFixed(1));
}
