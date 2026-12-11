// "Can't travel there" — an in-world realm change the destination check refused. The player stays
// where they are (Unity's RealmNavigator shows the same kind of notice instead of leaving).

import { ModalShell, openPopup } from '../../design'
import { Button } from '@dcl/one-ui'

export function openTravelError(
  message: string,
  onAction: () => void,
  { recoverWorldLink = false }: { recoverWorldLink?: boolean } = {}
): () => void {
  return openPopup(
    (close) => (
      <ModalShell title="Can't travel there" width={400} closeButton={false} ariaLabel="Can't travel there" actionsAlign="center" actions={
        <Button appearance="hud" onClick={recoverWorldLink ? onAction : close}>
          {recoverWorldLink ? 'Jump to Genesis Plaza' : 'OK'}
        </Button>
      }>
        <p>{message}</p>
      </ModalShell>
    ),
    recoverWorldLink ? { backdropClickCloses: false, confirmClose: () => false } : { onClose: onAction }
  )
}
