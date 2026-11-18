// /run probe-mod.mjs {"mod":"ControlLeft","ms":2000}
// Hold a modifier, then W for `ms`, release both; report distance and /movement_state while held.
export default async function (driver, { mod = 'ControlLeft', ms = 2000 }, lib) {
  await driver.console('/teleport 0 0')
  await lib.waitFor(async () => JSON.parse(await driver.console('/world_state')).inWorld, { what: 'inWorld' })
  await lib.sleep(1500)
  const pos = async () => (await driver.console('/player_position')).match(/[-\d.e]+/g).map(Number)
  const a = await pos()
  if (mod) await lib.keyEvent(driver, mod, true)
  await lib.keyEvent(driver, 'KeyW', true)
  await lib.sleep(ms * 0.75)
  const state = JSON.parse(await driver.console('/movement_state'))
  await lib.sleep(ms * 0.25)
  await lib.keyEvent(driver, 'KeyW', false)
  if (mod) await lib.keyEvent(driver, mod, false)
  await lib.sleep(1500)
  const b = await pos()
  const ws = JSON.parse(await driver.console('/world_state'))
  return { mod, from: a, to: b, dist: Math.hypot(b[0] - a[0], b[2] - a[2]), requested: state.requested, inWorld: ws.inWorld }
}
