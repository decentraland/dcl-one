
import type { CommunityMemberSection } from '@explorer-core/engine/protocol'
import { Button } from '@dcl/one-ui'

export type RequestAnswer = 'accepted' | 'rejected' | 'cancelled'

export function RequestRowActions({
  section,
  busy,
  onAnswer,
  onUnban
}: {
  section: CommunityMemberSection
  busy: boolean
  onAnswer: (intention: RequestAnswer) => void
  onUnban?: () => void
}): React.JSX.Element {
  if (section === 'requests') {
    return (
      <>
        <Button appearance="hud" size="sm" disabled={busy} onClick={() => onAnswer('accepted')}>ACCEPT</Button>
        <Button appearance="hud" size="sm" variant="secondary" disabled={busy} onClick={() => onAnswer('rejected')}>REJECT</Button>
      </>
    )
  }
  if (section === 'invites') {
    return <Button appearance="hud" size="sm" variant="secondary" disabled={busy} onClick={() => onAnswer('cancelled')}>CANCEL</Button>
  }
  return <Button appearance="hud" size="sm" variant="secondary" disabled={busy} onClick={onUnban}>UNBAN</Button>
}
