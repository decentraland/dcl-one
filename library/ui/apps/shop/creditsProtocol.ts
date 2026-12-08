// The Buy Credits protocol between the app frame and the web shell (/play), which holds the login pack orders are signed
// with. Nothing that decides a payment crosses from the app: parseCreditsOpen admits how it was pressed only.

export const CREDITS_PROTOCOL = 1

export const CREDITS_METHODS = {
  capabilities: 'credits.capabilities',
  open: 'credits.open'
} as const

export const CREDITS_EVENT = 'bevy-shell:credits'

export const CREDITS_BUSY = 'credits.busy'
export const CREDITS_UNAVAILABLE = 'credits.unavailable'

export interface CreditsCapabilities {
  v: typeof CREDITS_PROTOCOL
  available: boolean
  reason?: 'signedOut' | 'guest'
}

export interface CreditsOpenRequest {
  v: typeof CREDITS_PROTOCOL
  input?: 'pointer' | 'keyboard'
}

export interface CreditsEvent {
  type: typeof CREDITS_EVENT
  v: typeof CREDITS_PROTOCOL
  state: 'credited'
}

const object = (v: unknown): Record<string, unknown> | null => (v != null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

export function parseCreditsOpen(params: unknown): CreditsOpenRequest {
  const p = object(params)
  if (!p) throw new Error('bad credits.open request')
  const extra = Object.keys(p).filter((k) => k !== 'v' && k !== 'input')
  if (extra.length > 0) throw new Error('unexpected credits.open fields: ' + extra.join(', '))
  if (p.v !== CREDITS_PROTOCOL) throw new Error('unsupported credits protocol version')
  if (p.input !== undefined && p.input !== 'pointer' && p.input !== 'keyboard') throw new Error('bad credits.open input')
  return { v: CREDITS_PROTOCOL, ...(p.input ? { input: p.input } : {}) }
}

export function parseCreditsCapabilities(value: unknown): CreditsCapabilities {
  const p = object(value)
  if (!p || p.v !== CREDITS_PROTOCOL || typeof p.available !== 'boolean') return { v: CREDITS_PROTOCOL, available: false }
  return { v: CREDITS_PROTOCOL, available: p.available }
}

export function isCreditsEvent(value: unknown): value is CreditsEvent {
  const p = object(value)
  return p != null && p.type === CREDITS_EVENT && p.v === CREDITS_PROTOCOL && p.state === 'credited'
}
