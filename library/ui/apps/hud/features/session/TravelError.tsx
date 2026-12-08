// "Can't travel there": a realm change the destination check refused. The player stays where they are.

import { ModalShell, openPopup } from '../../design'
import { Button } from '@dcl/one-ui'

export function openTravelError(message: string, onClose: () => void): () => void {
  return openPopup(
    (close) => (
      <ModalShell title="Can't travel there" width={400} closeButton={false} ariaLabel="Can't travel there" actionsAlign="center" actions={<Button appearance="hud" onClick={close}>OK</Button>}>
        <p>{message}</p>
      </ModalShell>
    ),
    { onClose }
  )
}
