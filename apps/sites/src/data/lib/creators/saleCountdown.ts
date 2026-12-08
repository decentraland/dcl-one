
export function saleTimeLeft(endsAt: number | undefined, now: number = Date.now()): number {
  if (endsAt == null) return Infinity
  return Math.max(0, endsAt - now)
}

export type CountdownUnits = { days: string; hours: string; minutes: string; seconds: string }
const UNITS: CountdownUnits = { days: 'd', hours: 'h', minutes: 'm', seconds: 's' }

export function formatCountdown(msLeft: number, units: CountdownUnits = UNITS): string {
  if (!isFinite(msLeft) || msLeft <= 0) return ''
  const totalSec = Math.floor(msLeft / 1000)
  const d = Math.floor(totalSec / 86400)
  const h = Math.floor((totalSec % 86400) / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (d > 0) return h > 0 ? `${d}${units.days} ${h}${units.hours}` : `${d}${units.days}`
  if (h > 0) return `${h}${units.hours} ${m}${units.minutes}`
  if (m > 0) return `${m}${units.minutes} ${s}${units.seconds}`
  return `${s}${units.seconds}`
}

export function countdownTickMs(msLeft: number): number {
  if (!isFinite(msLeft) || msLeft <= 0) return 0
  return msLeft < 3600_000 ? 1000 : 60_000
}
