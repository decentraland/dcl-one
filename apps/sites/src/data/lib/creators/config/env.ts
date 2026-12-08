export enum Env {
  DEVELOPMENT = 'dev',
  STAGING = 'stg',
  PRODUCTION = 'prod'
}

const DOMAIN = 'decentraland'

const ENV_BY_NAME: Record<string, Env> = {
  dev: Env.DEVELOPMENT,
  development: Env.DEVELOPMENT,
  zone: Env.DEVELOPMENT,
  stg: Env.STAGING,
  staging: Env.STAGING,
  today: Env.STAGING,
  prod: Env.PRODUCTION,
  production: Env.PRODUCTION,
  org: Env.PRODUCTION
}

function envOfHost(host: string): Env | undefined {
  // A fully qualified host (decentraland.org.) is the same site.
  const labels = host.split(':')[0].toLowerCase().replace(/\.$/, '').split('.')
  const tld = labels[labels.length - 1]
  return labels[labels.length - 2] === DOMAIN ? ENV_BY_NAME[tld] : undefined
}

export function isDecentralandHost(host: string): boolean {
  return envOfHost(host) !== undefined
}

export function isProductionHost(host: string): boolean {
  return envOfHost(host) === Env.PRODUCTION
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]']
const PRIVATE_IPV4 = /^(?:10|127)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./
const PRIVATE_IPV6 = /^\[(?:fe[89ab]|f[cd])/

/** Whether `host`, port and trailing dot already off, is a name only this machine or its network answers. */
export function isLocalName(name: string): boolean {
  if (!name || LOCAL_HOSTS.includes(name) || name.endsWith('.localhost') || name.endsWith('.local')) return true
  if (name.startsWith('[')) return PRIVATE_IPV6.test(name)
  return !name.includes('.') || PRIVATE_IPV4.test(name)
}

/** Whether the page's node supplies its environment: false on Decentraland's own hosts (their domain carries it), on local, private, link-local, mDNS or single-label names, and with no host; true elsewhere, where the node serves the builder, relay and marketplace. */
export function followsNodeNetwork(host: string): boolean {
  const name = host.replace(/:\d+$/, '').toLowerCase().replace(/\.$/, '')
  if (isLocalName(name)) return false
  return !isDecentralandHost(host)
}

const ENV_BY_NETWORK_ID: Record<number, Env> = { 1: Env.PRODUCTION, 11155111: Env.DEVELOPMENT }

export function isNodeEnvUnknown(location: Pick<Location, 'host'> | undefined, nodeNetworkId?: number): boolean {
  return !!location && followsNodeNetwork(location.host) && !ENV_BY_NETWORK_ID[nodeNetworkId ?? 0]
}

export function resolveEnv(
  location: Pick<Location, 'host' | 'search'> | undefined,
  fallback: Env,
  nodeNetworkId?: number
): Env {
  if (!location) return fallback
  if (followsNodeNetwork(location.host)) return ENV_BY_NETWORK_ID[nodeNetworkId ?? 0] ?? fallback
  const ofHost = envOfHost(location.host)
  if (ofHost === Env.PRODUCTION) return ofHost
  const requested = new URLSearchParams(location.search).get('env')?.toLowerCase()
  return (requested && ENV_BY_NAME[requested]) || ofHost || fallback
}

export type EnvConfig = {
  get: (name: string, defaultValue?: string) => string
  is: (env: Env) => boolean
  getEnv: () => Env
}

export function createEnvConfig(configByEnv: Partial<Record<Env, Record<string, string>>>, env: Env): EnvConfig {
  const values = configByEnv[env]
  return {
    get: (name, defaultValue = '') => {
      if (!values) throw new Error(`Could not find a config for env=${env}`)
      return name in values ? values[name] : defaultValue
    },
    is: candidate => env === candidate,
    getEnv: () => env
  }
}
