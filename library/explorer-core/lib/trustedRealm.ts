// Which start-up realms the Explorer enters without asking: Decentraland's own hosts, the session's
// own base domain, and the catalysts of the server list. `realm` arrives in a link, so trusting a
// host here drops the question for every player: it must be infrastructure Decentraland runs.
//
// The static part is also the engine's (`common::trusted_realm`), which decides on native whether
// to boot into the realm or hold the world for the gate. Both run every row of
// trustedRealmCases.json.

import type { UntrustedParam } from '../hostContract'

/** On the native HUD's url: the engine held the world on its default realm, because its static rule
 *  does not trust the realm the launch asked for (`realm=`). The page decides, then travels there.
 *  Only the engine writes it; a web page never reads it. */
export const REALM_HELD_PARAM = 'realmHeld'

/** What the static rule needs to know about the session. */
export interface RealmSession {
  /** The session's base domain. */
  baseDomain: string
  /** Whether the deployment chose that domain itself (native `--base-domain`, a page hosted outside
   *  Decentraland's domains) rather than running on one of Decentraland's. */
  customBaseDomain: boolean
  /** Where this deployment serves its own realms: the base urls of its realm provider, worlds
   *  server and catalyst. A realm at or below one of them is the deployment's own. */
  services: readonly string[]
}

/** The gate's line for an untrusted realm. */
export const REALM_WARNING =
  'Starts you in a realm on this server, which Decentraland does not run. Whoever runs it decides what you see and what runs there, and sees your address and wallet.'

// Production is trusted host by host: one stray subdomain, or one dangling DNS record under the
// domain, would otherwise be a realm switch nobody is asked about. Over https only, as every host
// but loopback: on cleartext whoever sits on the network answers as the host.
const TRUSTED_HOSTS = ['sdk-team-cdn.decentraland.org', 'realm-provider-ea.decentraland.org', 'worlds-content-server.decentraland.org']
// Trusted down to every subdomain, over https only. Covers test deployments minted per run.
const TRUSTED_DOMAINS = ['decentraland.zone']
// Never a custom base domain, whatever the caller says.
const DECENTRALAND_DOMAINS = ['decentraland.org', 'decentraland.zone']
// Resolves what is not an absolute url, as a fetch would: a scheme-relative `//host` names a host,
// anything else stays on this one.
const NO_HOST = 'base.invalid'

function withinDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/** `url::Url::is_loopback` in the engine: `localhost` itself, 127/8 and `::1`. */
function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127(\.\d+){3}$/.test(host)
}

/** The url a realm names; `'none'` when it names no server (not a url, or a path on this host);
 *  `'unreadable'` when it is written as a url and does not parse, which nothing vouches for. */
function realmUrl(realm: string): URL | 'none' | 'unreadable' {
  try {
    return new URL(realm)
  } catch {
    try {
      const resolved = new URL(realm, `https://${NO_HOST}/`)
      return resolved.hostname === NO_HOST ? 'none' : resolved
    } catch {
      return 'unreadable'
    }
  }
}

/** A world name, as the engine tells one from a url (`ipfs::map_realm_name`): it is looked up on the
 *  deployment's own worlds server. */
function isWorldName(realm: string): boolean {
  return realm.endsWith('.dcl.eth') && !realm.startsWith('https://')
}

/** Whether `url` is `service` or a path below it, on the same scheme, host and port. */
function isUnder(url: URL, service: string): boolean {
  let base: URL
  try {
    base = new URL(service)
  } catch {
    return false
  }
  if (url.origin !== base.origin || (base.protocol !== 'http:' && base.protocol !== 'https:')) return false
  const path = base.pathname.replace(/\/+$/, '')
  return url.pathname === path || url.pathname.startsWith(`${path}/`)
}

/**
 * Whether `realm` needs no question and no lookup: a world name, something that names no server,
 * loopback, over https one of Decentraland's named hosts or a host under its test domain or under
 * the session's own custom base domain, or an address the deployment serves its realms from.
 */
export function isStaticallyTrustedRealm(realm: string, session: RealmSession): boolean {
  if (isWorldName(realm)) return true
  const url = realmUrl(realm)
  if (url === 'none') return true
  if (url === 'unreadable' || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false
  const host = url.hostname
  if (isLoopback(host)) return true
  if (
    url.protocol === 'https:' &&
    (TRUSTED_HOSTS.includes(host) ||
      TRUSTED_DOMAINS.some((domain) => withinDomain(host, domain)) ||
      (session.customBaseDomain && !DECENTRALAND_DOMAINS.includes(session.baseDomain) && withinDomain(host, session.baseDomain)))
  )
    return true
  return session.services.some((service) => isUnder(url, service))
}

const comparable = (url: string): string => url.trim().replace(/\/+$/, '').toLowerCase()

/** Whether `realm` is a `baseUrl` of the catalyst server list (`/lambdas/contracts/servers`),
 *  ignoring case and trailing slashes. A body of another shape lists nothing. */
export function realmInServerList(realm: string, servers: unknown): boolean {
  if (!Array.isArray(servers)) return false
  const asked = comparable(realm)
  return servers.some((server) => {
    const baseUrl = (server as { baseUrl?: unknown } | null)?.baseUrl
    return typeof baseUrl === 'string' && comparable(baseUrl) === asked
  })
}

const TIMEOUT_MS = 4000

/** Reads the server list at `serversUrl` and looks `realm` up in it. No answer in time, or any
 *  failure, is "not listed": the player is asked. */
export async function fetchRealmInServerList(realm: string, serversUrl: string, timeoutMs: number = TIMEOUT_MS): Promise<boolean> {
  try {
    const r = await fetch(serversUrl, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) {
      void r.body?.cancel()
      return false
    }
    return realmInServerList(realm, await r.json())
  } catch {
    return false
  }
}

/** A start-up realm nothing vouches for yet: the gate's row for it, and the server list's answer. */
export interface PendingRealmTrust {
  param: UntrustedParam
  /** Whether the catalyst server list names the realm. Never rejects. */
  trusted: Promise<boolean>
}

/**
 * The question a launch's `realm` raises, or null when it raises none: no realm, or one the static
 * rule trusts. The lookup at `serversUrl` (the deployment's `/lambdas/contracts/servers`) starts
 * here, once, so the gate waits on one request however often it renders.
 */
export function launchRealmTrust(realm: string | null, session: RealmSession, serversUrl: string): PendingRealmTrust | null {
  if (realm == null || isStaticallyTrustedRealm(realm, session)) return null
  return { param: { name: 'realm', value: realm, warning: REALM_WARNING }, trusted: fetchRealmInServerList(realm, serversUrl) }
}
