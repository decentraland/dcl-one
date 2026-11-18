// dc.sh run "../night/feel/sample.mjs {\"minutes\":5,\"dir\":\"...\"}" — free play without locking the camera: every 5 s
// the movement scene replies panel and the player position; writes <dir>/samples.jsonl.
import fs from 'node:fs'; import path from 'node:path';
export default async function (driver, { minutes = 5, dir }, lib) {
  fs.mkdirSync(dir, { recursive: true });
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  await driver.appEval(`(() => { window.__keys = []; for (const t of ['keydown', 'keyup']) window.addEventListener(t, (e) => window.__keys.push({ type: e.type, code: e.code, trusted: e.isTrusted, ts: e.timeStamp, repeat: e.repeat }), true); return true })()`);
  const t0 = Date.now(); const pageT0 = await driver.appEval('performance.now()');
  const end = Date.now() + minutes * 60_000; const f = path.join(dir, 'samples.jsonl'); let n = 0;
  while (Date.now() < end) {
    const t = new Date().toISOString();
    let rep = null, pos = null; try { rep = JSON.parse(await driver.console('/movement_scene_replies')) } catch {} try { pos = await driver.console('/player_position') } catch {}
    fs.appendFileSync(f, JSON.stringify({ t, rep, pos }) + '\n'); n++;
    await lib.sleep(5000);
  }
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wallT0: t0, pageT0, keys: await driver.appEval('window.__keys.filter((k) => k.trusted)') }));
  return { samples: n };
}
