// What drives this page's HUD, and whether it has the scene editor. `search` is the ENTRY url's query: the engine's url sync
// rewrites the address.
import { isNativeHud } from '@hud-host'
import { editorOffered } from '@explorer-core/features/editorHost/config'

/**
 * `mock` (?mock=1): UI only, no engine, fake bridge (?previousLogin=1 → returning user). `engine` (default): the real engine
 * in a same-document canvas (EngineHost, no iframe) + the super-user bridge scene. `native` (?native=1): the HUD in a CEF
 * offscreen webview over the native engine; a JS shim bridges this app's BroadcastChannel to the engine's native relay.
 */
export type PageMode = 'mock' | 'engine' | 'native'

export const pageMode = (search: string): PageMode =>
  new URLSearchParams(search).get('mock') === '1' ? 'mock' : isNativeHud() ? 'native' : 'engine'

/** Whether this page offers Create: only the web engine can host the editor. */
export const editorOnPage = (search: string): boolean => pageMode(search) === 'engine' && editorOffered(location.hostname, search)
