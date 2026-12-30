// The whole HUD on a fake driver, for tests that need the real App and the session it builds. A
// test file using it mocks the session module through `capturingSession` (see capturedSession.ts).
import { render } from '@testing-library/react'
import { HudApp } from '../App'
import { captured } from './capturedSession'
import { FakeDriver, type Harness } from './harness'

/** Render the whole HUD on a fake driver; `session()` is the one the App built. */
export function renderHud(): Harness {
  const driver = new FakeDriver()
  driver.previousLogin = { userId: null }
  render(<HudApp createEngineDriver={() => driver} createBridgeClient={() => driver} ShopPage={() => null} />)
  return { driver, session: () => captured.session!, result: { current: null as never }, unmount: () => undefined }
}

/** Forget the captured session, after each test. */
export function forgetSession(): void {
  captured.session = null
}
