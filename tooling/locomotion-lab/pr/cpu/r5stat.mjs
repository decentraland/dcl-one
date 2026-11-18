// r5 blind-round traces: dispatch, redispatch, reply and frame-time stats per run.
// node r5stat.mjs <dir with r5-0N/play.jsonl>
import fs from 'node:fs'; import path from 'node:path';
const root = process.argv[2];
const q = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const rows = [];
for (const d of fs.readdirSync(root).filter((d) => /^r5-0\d$/.test(d)).sort()) {
  const fr = fs.readFileSync(path.join(root, d, 'play.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.type === 'frame');
  const f = fr.slice(1); // skip first frame (dt of boot)
  const n = f.length, secs = f.reduce((a, o) => a + o.dt, 0);
  const sent = f.filter((o) => o.extra.scene_sent != null);
  const redis = sent.filter((o) => o.extra.scene_redispatch === true);
  const replies = f.filter((o) => o.extra.scene_reply_late != null);
  const late = replies.filter((o) => o.extra.scene_reply_late > 0);
  const lag1 = replies.filter((o) => o.extra.scene_reply_frames >= 1);
  const moving = f.filter((o) => o.in && (o.in.fwd || o.in.right || o.in.jump));
  const dts = f.map((o) => o.dt * 1000);
  const dtRed = redis.map((o) => o.dt * 1000), dtNo = f.filter((o) => !(o.extra.scene_redispatch === true)).map((o) => o.dt * 1000);
  const sentMs = sent.map((o) => o.extra.scene_sent), sentRed = redis.map((o) => o.extra.scene_sent);
  rows.push({ run: d, build: ['r5-02', 'r5-04', 'r5-06', 'r5-08'].includes(d) ? 'C' : 'D', frames: n, secs: +secs.toFixed(1), fps: +(n / secs).toFixed(2),
    dispPerFrame: +(sent.length / n).toFixed(3), dispPerS: +(sent.length / secs).toFixed(1),
    redisPerFrame: +(redis.length / n).toFixed(3), redisOfDisp: +(redis.length / sent.length).toFixed(3),
    replyPerFrame: +(replies.length / n).toFixed(3), lateOfReplies: +(late.length / replies.length).toFixed(3), lag1OfReplies: +(lag1.length / replies.length).toFixed(3),
    movingShare: +(moving.length / n).toFixed(3),
    dtP50: +q(dts, 0.5).toFixed(2), dtP95: +q(dts, 0.95).toFixed(2), dtP99: +q(dts, 0.99).toFixed(2), dtMean: +(secs * 1000 / n).toFixed(2), over33: dts.filter((x) => x > 33.4).length,
    dtP95Redis: +q(dtRed, 0.95).toFixed(2), dtP95NoRedis: +q(dtNo, 0.95).toFixed(2), dtP50Redis: +q(dtRed, 0.5).toFixed(2), dtP50NoRedis: +q(dtNo, 0.5).toFixed(2),
    sentMsP50: +q(sentMs, 0.5).toFixed(2), sentMsRedisP50: +q(sentRed, 0.5).toFixed(2) });
}
const agg = (b) => { const r = rows.filter((x) => x.build === b); const F = r.reduce((a, x) => a + x.frames, 0); const w = (k) => +(r.reduce((a, x) => a + x[k] * x.frames, 0) / F).toFixed(3); return { run: b + ' (all)', build: b, frames: F, dispPerFrame: w('dispPerFrame'), redisPerFrame: w('redisPerFrame'), replyPerFrame: w('replyPerFrame'), lateOfReplies: w('lateOfReplies'), dtMean: w('dtMean') }; };
console.log(JSON.stringify({ rows, agg: [agg('C'), agg('D')] }, null, 1));
const keys = Object.keys(rows[0]);
console.log(keys.join('\t')); for (const r of rows) console.log(keys.map((k) => r[k]).join('\t'));
