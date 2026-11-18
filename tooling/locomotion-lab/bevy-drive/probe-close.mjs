// Reproduce the driver's "frames: none": close the page target (as closing the tab/window does),
// then ask the console with a short timeout.
import { start, log } from './lib.mjs'
const driver = await start({})
try {
  log({ before: driver.contextsSeen() })
  await driver.pageSend('Page.close').catch((e) => log({ closeErr: e.message }))
  await new Promise((r) => setTimeout(r, 2000))
  log({ after: driver.contextsSeen() })
  await driver.console('/world_state', { timeout: 5000 }).then((o) => log({ out: o }), (e) => log({ error: e.message }))
} finally { await driver.close() }
