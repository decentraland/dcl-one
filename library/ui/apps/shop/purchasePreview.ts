// The purchase dialog's avatar, between the web shell (which draws the dialog, over the app's frame) and the app (the
// HUD and the engine). The dialog's avatar window is see-through once the avatar is drawn: the shell tells the app
// where it is and what the buyer is looking at (a wearable to try on, or an emote to play), the app has the engine
// draw the buyer's avatar there and every layer of its own page cut open over it, and says when it is drawn (or
// cannot be), so the shell opens the window only then. Display only, in both directions: what is bought, how and at
// what price stays in the shell's own dialog and request, and nothing here reaches a payment.

/** Shell → app: open (or move, or change) the avatar, or close it (`open: null`). */
export const SHOP_PREVIEW_EVENT = 'bevy-shell:shop-preview'
/** App → shell: the avatar is drawn and on show (`ready`), or can't be (`failed`). */
export const SHOP_PREVIEW_STATE = 'bevy-app:shop-preview'
export const SHOP_PREVIEW_PROTOCOL = 1

export interface ShopPreviewRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ShopPreviewOpen {
  /** A new id is a new dialog's avatar; the same id moves or changes the one on show. */
  id: number
  /** The item's urn: worn over the buyer's look, or, for an emote, played on it. */
  urn: string
  emote: boolean
  /** A wearable's category (what it replaces on the look); null when unknown. */
  category: string | null
  /** The window on screen, in CSS pixels of the shell's page (the app's frame covers it from its top-left). */
  rect: ShopPreviewRect
  dpr: number
  /** The window's corner radius, in the same pixels. */
  radius: number
  /** An emote's PLAY / STOP: whether it plays. */
  playing: boolean
}

export interface ShopPreviewEvent {
  type: typeof SHOP_PREVIEW_EVENT
  v: typeof SHOP_PREVIEW_PROTOCOL
  open: ShopPreviewOpen | null
}

export interface ShopPreviewState {
  type: typeof SHOP_PREVIEW_STATE
  v: typeof SHOP_PREVIEW_PROTOCOL
  id: number
  state: 'ready' | 'failed'
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const isRect = (r: unknown): r is ShopPreviewRect => {
  const o = r as Record<string, unknown> | null
  return o != null && typeof o === 'object' && finite(o.x) && finite(o.y) && finite(o.width) && finite(o.height) && o.width > 0 && o.height > 0
}
const URN = /^urn:decentraland:[\w:.-]+$/i

/** The shell's event as the app reads it: null for anything else, or anything malformed. */
export function parsePreviewEvent(m: Record<string, unknown>): ShopPreviewEvent | null {
  if (m.type !== SHOP_PREVIEW_EVENT || m.v !== SHOP_PREVIEW_PROTOCOL) return null
  if (m.open === null) return { type: SHOP_PREVIEW_EVENT, v: SHOP_PREVIEW_PROTOCOL, open: null }
  const o = m.open as Record<string, unknown> | null
  if (o == null || typeof o !== 'object') return null
  if (!finite(o.id) || typeof o.urn !== 'string' || !URN.test(o.urn) || typeof o.emote !== 'boolean' || !isRect(o.rect)) return null
  if (o.category != null && typeof o.category !== 'string') return null
  return {
    type: SHOP_PREVIEW_EVENT,
    v: SHOP_PREVIEW_PROTOCOL,
    open: {
      id: o.id,
      urn: o.urn,
      emote: o.emote,
      category: (o.category as string | null | undefined) ?? null,
      rect: { x: o.rect.x, y: o.rect.y, width: o.rect.width, height: o.rect.height },
      dpr: finite(o.dpr) && o.dpr > 0 ? o.dpr : 1,
      radius: finite(o.radius) && o.radius > 0 ? o.radius : 0,
      playing: o.playing === true
    }
  }
}

/** The app's answer as the shell reads it: null for anything else. */
export function parsePreviewState(m: Record<string, unknown>): ShopPreviewState | null {
  if (m.type !== SHOP_PREVIEW_STATE || m.v !== SHOP_PREVIEW_PROTOCOL || !finite(m.id)) return null
  if (m.state !== 'ready' && m.state !== 'failed') return null
  return { type: SHOP_PREVIEW_STATE, v: SHOP_PREVIEW_PROTOCOL, id: m.id, state: m.state }
}
