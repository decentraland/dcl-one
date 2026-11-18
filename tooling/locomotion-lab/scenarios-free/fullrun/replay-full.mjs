// bash bevy-drive/dc.sh run "../scenarios-free/fullrun/replay-full.mjs {\"scenario\":\"<abs>/r3s1-full.scenario.json\",\"out\":\"<abs>/replay.jsonl\"}"
// Kata qmt7 item 5: replay a format-2 free-run scenario (keys + camera track, convert.mjs) in the running Bevy session,
// draining the trace every `drainSeconds` (default 20) into <out> as freeplay/record-free.mjs records it. Spawn, start
// and dt as recorded (r3s1/r3s2: --spawn 64,0,64,0 --start still --dt real); the player must stand still at the
// spawn for the settle before t = 0. Returns when the run ends (duration) and the footer is appended.
import fs from 'node:fs'; import path from 'node:path';
export default async function (driver, { scenario, out, drainSeconds = 20, spawn = '64,0,64,0', start = 'still', dt = 'real', fps = 60 }, lib) {
  if (!scenario || !out) throw new Error('scenario (format-2 JSON file) and out (trace file) are required');
  const scn = JSON.parse(fs.readFileSync(scenario, 'utf8'));
  if (scn.format !== 2 || !Array.isArray(scn.camera)) throw new Error(`${scenario}: not a format-2 scenario with a camera track`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, '');
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  const started = await driver.console(`/movement_trace play --fps ${fps} --dt ${dt} --spawn ${spawn} --start ${start} ${JSON.stringify(scn)}`, 120_000);
  const hardEnd = Date.now() + (scn.duration + 120) * 1000;
  let chunks = 0, st;
  for (;;) {
    await lib.sleep(drainSeconds * 1000);
    st = JSON.parse(await driver.console('/movement_trace status'));
    if (st.phase === 'done' || st.phase === 'failed' || st.phase === 'idle') break;
    if (st.phase === 'running') {
      const text = await driver.console('/movement_trace drain', 120_000);
      if (text) { fs.appendFileSync(out, text); chunks++; }
    }
    if (Date.now() >= hardEnd) { await driver.console('/movement_trace stop'); st = JSON.parse(await driver.console('/movement_trace status')); break; }
  }
  if (st.phase === 'done') fs.appendFileSync(out, await driver.console('/movement_trace fetch', 120_000));
  return { started, chunks, phase: st.phase, error: st.error, frames: st.frames, out };
}
