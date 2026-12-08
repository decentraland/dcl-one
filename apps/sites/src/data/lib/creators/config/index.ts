import { Env, createEnvConfig, isNodeEnvUnknown, resolveEnv } from './env'
import dev from './env/dev.json'
import prod from './env/prd.json'
import stg from './env/stg.json'

export { Env } from './env'

const fallback =
  resolveEnv({ host: '', search: `?env=${import.meta.env.VITE_CREATORS_ENV ?? ''}` }, import.meta.env.DEV ? Env.DEVELOPMENT : Env.PRODUCTION)

const BY_ENV = {
  [Env.DEVELOPMENT]: dev,
  [Env.STAGING]: stg,
  [Env.PRODUCTION]: prod
}

export const config = createEnvConfig(
  BY_ENV,
  typeof window === 'undefined'
    ? fallback
    : resolveEnv(window.location, fallback, window.__DCL_PUBLIC__?.nodeNetworkId)
)

export const nodeEnvUnknown =
  typeof window !== 'undefined' && isNodeEnvUnknown(window.location, window.__DCL_PUBLIC__?.nodeNetworkId)

const search = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search)

/** `?unity=false` forces the Babylon preview renderer, a debugging escape hatch; any other value is ignored. */
export const previewRendererOverride: 'babylon' | null = search.get('unity') === 'false' ? 'babylon' : null

export const currentSearch = (): string => (typeof window === 'undefined' ? '' : window.location.search)
