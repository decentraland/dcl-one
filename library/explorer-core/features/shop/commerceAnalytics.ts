import { track } from '../../lib/analytics'
import { inShell, onShellMessage } from '../../lib/shell'
import { commerceWire } from './commerceContract.generated'

const SHELL_ANALYTICS = 'bevy-shell:commerce-analytics'

type Event = keyof typeof commerceWire.events
type ShellEvent = { [K in Event]: typeof commerceWire.events[K] extends { page_only: true } ? never : K }[Event]
type FieldRule = { nullable?: true } & (
  | { type: 'number' }
  | { type: 'boolean' }
  | { type: 'label'; values: readonly string[]; http_code?: true }
)

const fieldRules: Record<keyof typeof commerceWire.fields, FieldRule> = commerceWire.fields

function isAggregateField(rule: FieldRule, value: unknown): boolean {
  if (value === null) return rule.nullable === true
  if (rule.type === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0
  if (rule.type === 'boolean') return typeof value === 'boolean'
  return typeof value === 'string' && (rule.values.includes(value) || (rule.http_code === true && /^http_\d{3}$/.test(value)))
}

function aggregateFields(event: Event, properties: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const key of commerceWire.events[event].fields) {
    const value = properties[key]
    if (isAggregateField(fieldRules[key], value)) fields[key] = value
  }
  return fields
}

function isShellEvent(event: unknown): event is ShellEvent {
  return typeof event === 'string' && Object.hasOwn(commerceWire.events, event)
    && !('page_only' in commerceWire.events[event as Event])
}

type ShopDiscoveryEvent =
  | 'shop_section_opened'
  | 'Shop Viewed Page'
  | 'Shop Searched'
  | 'Shop Applied Filter'
  | 'shop_cart_opened'
  | 'Shop Added To Cart'
  | 'Shop Removed From Cart'
  | 'credits_buy_fallback_web'

export type ShellCommerceAnalytics = (account: string, event: ShellEvent, properties: Record<string, unknown>) => void

export function bestEffortCommerceAnalytics(analytics: ShellCommerceAnalytics): ShellCommerceAnalytics {
  return (...receipt) => {
    try {
      analytics(...receipt)
    } catch {
      // Payment and lock handling must continue if telemetry is unavailable.
    }
  }
}

export function trackShop(event: ShopDiscoveryEvent, properties: Record<string, unknown>): void {
  const fields = event === 'credits_buy_fallback_web' ? aggregateFields(event, properties) : properties
  track(event, { ...fields, platform: 'explorer' })
}

export function shellCommerceMessage(account: string, event: ShellEvent, properties: Record<string, unknown>) {
  return { type: SHELL_ANALYTICS, account, event, properties: aggregateFields(event, properties) }
}

/** The wallet-owning shell reports outcomes to the signed-in HUD's own analytics session. */
export function listenForShellCommerce(account: string | null): (() => void) | undefined {
  if (!inShell || !account) return
  return onShellMessage(SHELL_ANALYTICS, (message) => {
    if (typeof message.account !== 'string' || message.account.toLowerCase() !== account.toLowerCase()) return
    const { event, properties } = message
    if (!isShellEvent(event) || properties == null || typeof properties !== 'object' || Array.isArray(properties)) return
    const fields = aggregateFields(event, properties as Record<string, unknown>)
    track(event, 'omit_platform' in commerceWire.events[event] ? fields : { ...fields, platform: 'explorer' })
  })
}
