// The buttons on a pending request's, invite's or ban's row in the community card's Members sections:
// REJECT and ACCEPT on a join request, CANCEL on an invite sent, UNBAN on a banned member, each the
// design system's `md` button at its own width. Disabled while the row's own answer runs. The
// Communities page's Requests Received cards draw their own.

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
        <Button variant="secondaryLight" size="md" disabled={busy} onClick={() => onAnswer('rejected')}>REJECT</Button>
        <Button variant="primary" size="md" disabled={busy} onClick={() => onAnswer('accepted')}>ACCEPT</Button>
      </>
    )
  }
  if (section === 'invites') return <Button variant="secondaryLight" size="md" disabled={busy} onClick={() => onAnswer('cancelled')}>CANCEL</Button>
  return <Button variant="secondaryLight" size="md" disabled={busy} onClick={onUnban}>UNBAN</Button>
}
