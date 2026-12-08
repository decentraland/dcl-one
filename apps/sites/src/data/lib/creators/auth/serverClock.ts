// Signed requests (ADR-44) carry the device clock, and servers reject one more than 60s off their own. This module measures the offset and corrects signing timestamps, so a wrong device clock no longer locks the creator out.
import { catalystUrl } from '../../catalyst/bases'
import { config } from '../config'
import { isDecentralandHost } from '../config/env'

/**
 * Drift below this is left alone: it fits inside the servers' 60s window, and a correction measured over a slow network would be noisier than the drift.
 */
const MAX_UNCORRECTED_DRIFT_MS = 30 * 1000

/**
 * Offsets beyond this are not trusted: a clock that far off is more likely a bad reading, and applying it would refuse every later signed request.
 */
const MAX_CORRECTION_MS = 7 * 24 * 60 * 60 * 1000

/**
 * How long a measurement (or a failed attempt) stands; refusals inside this window reuse it instead of reading server time again.
 */
const MEASUREMENT_TTL_MS = 60 * 1000

let offsetMs = 0
let measuredAt: number | null = null
let pending: Promise<void> | null = null

export function serverClockOffset(): number {
  return offsetMs
}

/** The time to sign with: the device clock, corrected by the measured offset. */
export function serverNow(): number {
  return Date.now() + offsetMs
}

/**
 * The public time source (`currentTime`, CORS-enabled) of whoever checks the signatures: the environment peer on a Decentraland host, else the node serving the page.
 */
export const clockUrl = (host = typeof window === 'undefined' ? '' : window.location.host) =>
  isDecentralandHost(host) ? `${config.get('PEER_URL')}/lambdas/status` : `${catalystUrl()}/lambdas/status`

async function measureOffset(): Promise<number | null> {
  const sentAt = Date.now()
  const response = await fetch(clockUrl())
  const receivedAt = Date.now()
  const body = (await response.json().catch(() => null)) as { currentTime?: unknown } | null
  if (!response.ok || typeof body?.currentTime !== 'number' || !Number.isFinite(body.currentTime)) return null
  return body.currentTime - (sentAt + receivedAt) / 2
}

/**
 * Brings the correction up to date after a refused signed request. Fails closed: an unreadable or implausible server time keeps the old correction. Concurrent refusals share one measurement. Compare `serverClockOffset()` before and after to see whether re-signing can succeed.
 */
export function resyncServerClock(): Promise<void> {
  if (measuredAt !== null && Date.now() - measuredAt < MEASUREMENT_TTL_MS) return Promise.resolve()
  pending ??= (async () => {
    try {
      const measured = await measureOffset()
      if (measured === null || Math.abs(measured) > MAX_CORRECTION_MS) return
      offsetMs = Math.abs(measured) > MAX_UNCORRECTED_DRIFT_MS ? Math.round(measured) : 0
    } catch {
      // The server time couldn't be read: keep signing as before.
    } finally {
      // A failed read starts the window too, so an unreachable /status isn't asked again on every 401.
      measuredAt = Date.now()
      pending = null
    }
  })()
  return pending
}

/**
 * Test seam: forget the measured offset.
 * @param offset the correction to start from, for a test that needs one measured
 */
export function resetServerClock(offset = 0): void {
  offsetMs = offset
  measuredAt = null
  pending = null
}
