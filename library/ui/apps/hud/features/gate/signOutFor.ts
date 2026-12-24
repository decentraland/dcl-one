import { isNativeHud } from '@hud-host'
import type { EngineSession } from '../session/useEngineSession'
import { signOutOfWorld } from './signOutOfWorld'

/**
 * The sign-out for where the player is. The engine keeps its account while a realm is loaded, in world or behind the startup
 * lobby once Create has travelled from it, so there the page loads again (signOutOfWorld); before that it signs out in place.
 * The desktop client has no page to load again: always in place.
 */
export function signOutFor(session: EngineSession): () => void {
  const realmLoaded = session.phase === 'world' || session.phase === 'entering' || session.editor.travelledFromLobby
  return realmLoaded && !isNativeHud() ? signOutOfWorld : session.logout
}
