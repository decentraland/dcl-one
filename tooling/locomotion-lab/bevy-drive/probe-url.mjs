// Boot at a url (guest from the start page), wait for inWorld, print where we landed.
//   node probe-url.mjs '<url>'
import { start, json, waitFor, log, shot } from './lib.mjs'
const url = process.argv[2]
const driver = await start({ url, guestFirst: /[?&](realm|position)=/.test(url) })
try {
  const s = await waitFor(async () => { const s = await json(driver, '/world_state'); return s.inWorld ? s : null }, { what: 'inWorld', timeout: 150_000 })
  log({ url, realmName: s.realmName, realm: s.realm, position: s.position, worldHeld: s.worldHeld })
  await shot(driver, 'url-' + (process.argv[3] ?? 'x'))
} catch (e) { log({ url, error: e.message }) } finally { await driver.close() }
