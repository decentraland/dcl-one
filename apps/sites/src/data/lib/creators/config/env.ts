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

/** The environment a Decentraland host serves: `.org` production, `.today` staging, `.zone` development. */
function envOfHost(host: string): Env | undefined {
  // A fully qualified host (decentraland.org.) is the same site.
  const labels = host.split(':')[0].toLowerCase().replace(/\.$/, '').split('.')
  const tld = labels[labels.length - 1]
  return labels[labels.length - 2] === DOMAIN ? ENV_BY_NAME[tld] : undefined
}

/** Whether `host` is one of Decentraland's own domains (`.org`, `.today`, `.zone`). */
export function isDecentralandHost(host: string): boolean {
  return envOfHost(host) !== undefined
}

export function isProductionHost(host: string): boolean {
  return envOfHost(host) === Env.PRODUCTION
}

const DEPLOYED_DOMAINS = ['dcl.dev', 'dcl.live']

/** Whether `host` is a deployed host of this app, `dcl.dev` or `dcl.live`, or one of their subdomains. */
export function isDeployedHost(host: string): boolean {
  const name = host.split(':')[0].toLowerCase().replace(/\.$/, '')
  return DEPLOYED_DOMAINS.some(domain => name === domain || name.endsWith(`.${domain}`))
}

const ENV_BY_NETWORK_ID: Record<number, Env> = { 1: Env.PRODUCTION, 11155111: Env.DEVELOPMENT }

/** Whether the page sits on a deployed host whose node has not told which network it works on. */
export function isNodeEnvUnknown(location: Pick<Location, 'host'> | undefined, nodeNetworkId?: number): boolean {
  return !!location && isDeployedHost(location.host) && !ENV_BY_NETWORK_ID[nodeNetworkId ?? 0]
}

/**
 * The environment for this page load.
 * @param nodeNetworkId the node's Ethereum network: 1 production, 11155111 development
 * @returns on a deployed host, the node's network's environment, or `fallback` while it is unknown, `?env=`
 *   ignored either way; elsewhere the Decentraland host's, which `?env=` may switch outside production; else
 *   `fallback`
 */
export function resolveEnv(
  location: Pick<Location, 'host' | 'search'> | undefined,
  fallback: Env,
  nodeNetworkId?: number
): Env {
  if (!location) return fallback
  if (isDeployedHost(location.host)) return ENV_BY_NETWORK_ID[nodeNetworkId ?? 0] ?? fallback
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

/** The values of one environment, read by name. */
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
