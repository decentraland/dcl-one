// "Can't travel there" — an in-world realm change the destination check refused. The player stays
// where they are and see this notice instead of leaving.

import { ExplorerDialog, openPopup } from '../../design'
import { Button } from '@dcl/one-ui'

export function openTravelError(message: string, onClose: () => void): () => void {
  return openPopup(
    (close) => (
      <ExplorerDialog title="Can't travel there" actions={<Button appearance="hud" size="dialog" onClick={close}>OK</Button>}>
        {message}
      </ExplorerDialog>
    ),
    { onClose }
  )
}
