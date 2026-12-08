// Where the editor package comes from and which services it talks to. Read by the Create chunk only; config.ts holds the HUD's needs.

import { isLoopback, PINNED_EDITOR, RELEASED_EDITOR } from './config'

export interface EditorPin {
  base: string
  /** SRI hash of `<base>editor.js` (it covers the editor's own manifest); null: not checked. */
  editorJsIntegrity: string | null
  editorSceneEntity: string | null
}

/** A published package and an npm dist-tag: each load resolves the tag, so a release is a publish on that tag. */
export interface EditorRelease {
  package: string
  tag: string
}

const REGISTRY = 'https://registry.npmjs.org'
const CDN = 'https://unpkg.com'
// the registry's answer builds a url: only a version gets in
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** The version a release resolves to now. The CDN caches tags for days, so the uncached registry names the version and the CDN serves its immutable directory. */
export async function releasedPin(release: EditorRelease): Promise<EditorPin> {
  const res = await fetch(`${REGISTRY}/${release.package}/${release.tag}`, { cache: 'no-cache' })
  if (!res.ok) throw new Error(`the npm registry answered ${res.status} for ${release.package}@${release.tag}`)
  const { version } = (await res.json()) as { version?: unknown }
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error(`${release.package}@${release.tag} names no version`)
  return { base: `${CDN}/${release.package}@${version}/`, editorJsIntegrity: null, editorSceneEntity: null }
}

export interface EditorServices {
  projects: string | null
  worldsContent: string
  signed?: SignedServices
}

export interface SignedServices {
  worldsContent: string
  commsGatekeeper: string
  storage: string
  creatorsData: string
  multiplayer: string
}

export interface EditorSource extends EditorPin {
  services: EditorServices
}

const signedFor = (tld: 'zone' | 'org'): SignedServices => ({
  worldsContent: `https://worlds-content-server.decentraland.${tld}`,
  commsGatekeeper: `https://comms-gatekeeper.decentraland.${tld}`,
  storage: `https://storage.decentraland.${tld}`,
  creatorsData: 'https://creators-data.decentraland.org/v2',
  multiplayer: `https://multiplayer-server.decentraland.${tld}`
})
const SIGNED_SERVICES = [signedFor('zone'), signedFor('org')]

// a Worlds server of either environment brings its own; a local one none
function withSigned(services: Omit<EditorServices, 'signed'>): EditorServices {
  const signed = SIGNED_SERVICES.find((s) => s.worldsContent === services.worldsContent.replace(/\/+$/, ''))
  return signed == null ? services : { ...services, signed }
}

/** Services of the released package, on the base domain so a link can't redirect deployments. */
const pinnedServices = (baseDomain: string): EditorServices =>
  withSigned({
    projects: 'https://web-editor-dev.dclregenesislabs.xyz',
    worldsContent: `https://worlds-content-server.${baseDomain}`
  })

const LOOPBACK_SERVICES: EditorServices = {
  projects: 'http://localhost:8787',
  worldsContent: 'https://worlds-content-server.decentraland.org'
}
const SERVICE_PARAMS = { projects: 'editor-projects', worldsContent: 'editor-worlds' } as const

/** `?editor-tag=next` opens the released `next` build; only tags the editor's CI publishes can load. */
const EDITOR_TAGS = ['latest', 'next'] as const
const TAG_PARAM = 'editor-tag'
const releaseTag = (search: string, fallback: string): string =>
  EDITOR_TAGS.find((tag) => tag === new URLSearchParams(search).get(TAG_PARAM)) ?? fallback

// deploy/web/PREVIEW_REALM.md
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

// local services only: a link must not point a player's projects or deployments at another server
function serviceUrl(raw: string | null): string | null {
  if (raw == null || !URL.canParse(raw)) return null
  const url = new URL(raw)
  return /^https?:$/.test(url.protocol) && isLoopback(url.hostname) ? (url.origin + url.pathname).replace(/\/+$/, '') : null
}

const ownPackage = (hostname: string): boolean => isLoopback(hostname) && (import.meta.env.DEV || RELEASED_EDITOR == null)

export const hasEditor = (hostname: string): boolean => ownPackage(hostname) || RELEASED_EDITOR != null

/** The editor this page opens, or null. Loopback serves its own package (vite.config.ts `editorPackage`), a pinned host its pin, anywhere else the release. */
export async function editorSource(search: string, hostname: string, pageDir: string, baseDomain: string): Promise<EditorSource | null> {
  const loopback = isLoopback(hostname)
  const pinned = PINNED_EDITOR?.hosts.includes(hostname) === true ? PINNED_EDITOR : null
  const pin: EditorPin | null = ownPackage(hostname)
    ? { base: `${pageDir}editor/`, editorJsIntegrity: null, editorSceneEntity: null }
    : pinned != null
      ? { base: pinned.base, editorJsIntegrity: pinned.editorJsIntegrity, editorSceneEntity: pinned.editorSceneEntity }
      : RELEASED_EDITOR == null
        ? null
        : await releasedPin({ ...RELEASED_EDITOR, tag: releaseTag(search, RELEASED_EDITOR.tag) })
  if (pin == null) return null
  if (!loopback) return { ...pin, services: pinnedServices(baseDomain) }
  const q = new URLSearchParams(search)
  return {
    ...pin,
    services: withSigned({
      projects: serviceUrl(q.get(SERVICE_PARAMS.projects)) ?? LOOPBACK_SERVICES.projects,
      worldsContent: serviceUrl(q.get(SERVICE_PARAMS.worldsContent)) ?? LOOPBACK_SERVICES.worldsContent
    })
  }
}

/** `?editor` opens the editor in-world; `?editor=<projectId>` also names the project. The engine rewrites a bare flag as `editor=true`, which names none. */
export function editorEntry(search: string): { open: boolean; project: string | null } {
  const value = new URLSearchParams(search).get('editor')
  return { open: value != null, project: value != null && value !== 'true' && PROJECT_ID.test(value) ? value : null }
}
