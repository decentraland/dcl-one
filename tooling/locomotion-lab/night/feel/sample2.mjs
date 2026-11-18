// dc.sh run "../night/feel/sample2.mjs {\"minutes\":10,\"dir\":\"...\"}" — free play, camera untouched. In the page: back-to-back
// /player_position (≈ every frame) and trusted key events; every 10 s flushed to <dir>/pos.jsonl, keys.jsonl, and the
// movement scene replies panel to samples.jsonl. Survives the window closing (data up to the last flush).
import fs from 'node:fs'; import path from 'node:path';
export default async function (driver, { minutes = 10, dir }, lib) {
  fs.mkdirSync(dir, { recursive: true });
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  await driver.appEval(`(() => {
    window.__keys = []; window.__pos = []; window.__run = true;
    for (const t of ['keydown', 'keyup']) window.addEventListener(t, (e) => { if (e.isTrusted && !e.repeat) window.__keys.push([performance.now(), e.type === 'keydown' ? 1 : 0, e.code]) }, true);
    (async () => { while (window.__run) { const t = performance.now(); const p = await window.engine_console_command('/player_position'); const m = await window.engine_console_command('/movement_state'); window.__pos.push([t, p, m]) } })();
    return true })()`);
  const end = Date.now() + minutes * 60_000; let n = 0;
  while (Date.now() < end) {
    await lib.sleep(10000);
    let pos = [], keys = [], rep = null;
    try { pos = await driver.appEval('window.__pos.splice(0)'); keys = await driver.appEval('window.__keys.splice(0)'); rep = JSON.parse(await driver.console('/movement_scene_replies')) } catch { break }
    fs.appendFileSync(path.join(dir, 'pos.jsonl'), pos.map((p) => JSON.stringify(p)).join('\n') + (pos.length ? '\n' : ''));
    fs.appendFileSync(path.join(dir, 'keys.jsonl'), keys.map((k) => JSON.stringify(k)).join('\n') + (keys.length ? '\n' : ''));
    fs.appendFileSync(path.join(dir, 'samples.jsonl'), JSON.stringify({ t: new Date().toISOString(), rep }) + '\n'); n++;
  }
  return { flushes: n };
}
