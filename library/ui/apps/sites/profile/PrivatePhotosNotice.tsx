import { Button } from '../../../index'
import { useProfileCopy } from './profile-copy'

/** The public gallery stays visible if the signed read for private photos fails. */
export function PrivatePhotosNotice({ onRetry }: { onRetry: () => void }) {
  const copy = useProfileCopy()
  return (
    <span role="status">
      {copy.privatePhotosFailed}{' '}
      <Button variant="text" size="sm" onClick={onRetry}>
        {copy.tryAgain}
      </Button>
    </span>
  )
}
