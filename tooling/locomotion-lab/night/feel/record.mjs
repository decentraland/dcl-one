// dc.sh run "<abs>/night/feel/record.mjs {\"minutes\":4,\"dir\":\"<abs out dir>\"}"
// Free play recorder: back-to-back /movement_trace runs with external (the player's own) keys, 120 s each,
// t = 0 on the first movement key after each start; idle > 30 s just restarts the run. Writes <dir>/play-<n>.jsonl.
import fs from 'node:fs'; import path from 'node:path';
const SCN = { format: 1, id: 'free-play', seed: 1, fps: 60, camera_yaw: 0, settle: 0.2, duration: 120, events: [{ t: 0, fwd: 0, right: 0, walk: false, sprint: false, jump: false }] };
export default async function (driver, { minutes = 4, dir }, lib) {
  fs.mkdirSync(dir, { recursive: true });
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  const end = Date.now() + minutes * 60_000; let n = 0; const log = [];
  while (Date.now() < end) {
    let st = JSON.parse(await driver.console(`/movement_trace play --fps 60 --input external ${JSON.stringify(SCN)}`));
    for (;;) {
      st = JSON.parse(await driver.console('/movement_trace status'));
      if (st.phase === 'done' || st.phase === 'failed') break;
      if (Date.now() > end + 5_000) { await driver.console('/movement_trace stop'); st = JSON.parse(await driver.console('/movement_trace status')); break; }
      await lib.sleep(500);
    }
    log.push({ phase: st.phase, error: st.error, at: new Date().toISOString() });
    if (st.phase === 'done' || st.phase === 'stopped' || st.last) {
      try { const text = await driver.console('/movement_trace fetch', 120_000); if (text && text.includes('"frame"')) fs.writeFileSync(path.join(dir, `play-${n++}.jsonl`), text); } catch (e) { log.push({ fetchError: String(e) }); }
    }
  }
  return { files: n, log };
}
