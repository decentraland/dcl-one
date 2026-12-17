// The session the real App builds, kept so a test can read it and drive its state. Imports only
// types, so a test's `vi.mock` factory of the session module can load it:
//
//   vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
//     (await import('../capturedSession')).capturingSession(await importOriginal()))
import type { EngineSession } from '../features/session/useEngineSession'

type SessionModule = typeof import('../features/session/useEngineSession')

export const captured: { session: EngineSession | null } = { session: null }

/** The session module, with `useEngineSession` keeping the session it builds in `captured`. */
export function capturingSession(original: SessionModule): SessionModule {
  return {
    ...original,
    useEngineSession: (...args: Parameters<SessionModule['useEngineSession']>) => {
      const session = original.useEngineSession(...args)
      captured.session = session
      return session
    }
  }
}
