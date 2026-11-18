// smoke: free-camera external recording works on the current wasm: press W 1 s, finish, fetch, check cam + frames
export default async function (driver, _a, lib) {
  await lib.waitFor(async () => { try { return JSON.parse(await driver.console('/world_state')).inWorld } catch { return false } }, { what: 'inWorld', timeout: 180_000 });
  const scn = { format: 2, id: 'smoke-free', seed: 1, fps: 60, settle: 0.2, duration: 30, events: [{ t: 0 }] };
  const started = await driver.console(`/movement_trace play --fps 60 --input external --camera free ${JSON.stringify(scn)}`);
  await lib.sleep(2000);
  await lib.keyEvent(driver, 'KeyW', true); await lib.sleep(1000); await lib.keyEvent(driver, 'KeyW', false); await lib.sleep(1000);
  const st1 = await driver.console('/movement_trace status');
  const drained = await driver.console('/movement_trace drain', 60_000);
  await driver.console('/movement_trace finish'); await lib.sleep(500);
  const rest = await driver.console('/movement_trace fetch', 60_000);
  const lines = (drained + rest).split('\n').filter(Boolean);
  const frames = lines.filter((l) => l.includes('"frame"'));
  const withCam = frames.filter((l) => l.includes('"cam"')).length;
  return { started: started.slice(0, 200), st1: st1.slice(0, 200), lines: lines.length, frames: frames.length, withCam, sample: frames[5]?.slice(0, 300) };
}
