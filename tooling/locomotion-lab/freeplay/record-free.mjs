// bash bevy-drive/dc.sh run "../freeplay/record-free.mjs {\"minutes\":10,\"out\":\"<abs path>/play.jsonl\"}"
// Free play with the camera: one `/movement_trace play --camera free --input external` run (format 2, up to 60 min),
// t = 0 on the first movement or jump key. Drains the lines every `drainSeconds` (default 20) into <out> so memory
// stays small and nothing is lost between chunks; at `minutes` it finishes the run and appends the rest (footer).
// Optional: "spawn": "x,y,z[,yaw]", "start": "placed" (default still: the player must stand still `settle` s first).
import fs from 'node:fs'; import path from 'node:path';
export default async function (driver, { minutes = 10, out, drainSeconds = 20, spawn, start = 'still', settle = 0.2 }, lib) {
  if (!out) throw new Error('out: the trace file to write');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, '');
  const scn = { format: 2, id: 'free-play', seed: 1, fps: 60, settle, duration: Math.min(3600, minutes * 60 + 60), events: [{ t: 0 }] };
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  const opts = ['--fps 60', '--input external', '--camera free', `--start ${start}`, spawn && `--spawn ${spawn}`].filter(Boolean).join(' ');
  const started = await driver.console(`/movement_trace play ${opts} ${JSON.stringify(scn)}`);
  const end = Date.now() + minutes * 60_000;
  let chunks = 0, st;
  for (;;) {
    await lib.sleep(drainSeconds * 1000);
    st = JSON.parse(await driver.console('/movement_trace status'));
    if (st.phase === 'done' || st.phase === 'failed' || st.phase === 'idle') break;
    if (st.phase === 'running') {
      const text = await driver.console('/movement_trace drain', 120_000);
      if (text) { fs.appendFileSync(out, text); chunks++; }
      if (Date.now() >= end) { await driver.console('/movement_trace finish'); st = JSON.parse(await driver.console('/movement_trace status')); break; }
    } else if (Date.now() >= end + 60_000) { await driver.console('/movement_trace stop'); break; }
  }
  if (st.phase === 'done') fs.appendFileSync(out, await driver.console('/movement_trace fetch', 120_000));
  return { started, chunks, phase: st.phase, error: st.error, frames: st.frames, out };
}
