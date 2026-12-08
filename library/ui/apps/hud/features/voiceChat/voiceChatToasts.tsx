import { useEffect, useRef } from 'react'
import { showToast } from '../../design'
import type { VoiceChatState } from '@explorer-core/engine/protocol'
import { useSession } from '../session/SessionContext'
import { onVoiceChatEvent } from '../session/useEngineSession'

/** Mounted at the top level so loading screens, teleports and full-screen pages do not drop broadcasts or replay the last error. */
export function VoiceChatToasts(): null {
  useVoiceChatToasts(useSession().voiceChat.state)
  return null
}

export function useVoiceChatToasts(state: VoiceChatState | null): void {
  useEffect(
    () =>
      onVoiceChatEvent((e) => {
        if (!e.isMember || e.status !== 'ended') return
        showToast(
          <>
            <b>{e.communityName || 'A community'}</b>&rsquo;s voice stream ended.
          </>
        )
      }),
    []
  )
  const lastSeq = useRef<number | null>(null)
  useEffect(() => {
    if (state == null) return
    if (lastSeq.current == null) {
      lastSeq.current = state.errorSeq
      return
    }
    if (state.errorSeq === lastSeq.current) return
    lastSeq.current = state.errorSeq
    if (state.error == null) return
    if (state.status === 'busy' || state.status === 'genericError') return
    showToast(state.error, { tone: state.errorIsNotice ? 'default' : 'error' })
  }, [state])
}
