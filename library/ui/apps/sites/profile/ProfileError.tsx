import { Button } from '../../../index'
import { useProfileCopy } from './profile-copy'

export function ProfileError({
  title,
  body,
  onRetry
}: {
  title: string
  body: string
  onRetry?: () => void
}) {
  const copy = useProfileCopy()
  return (
    <main role="alert">
      <h1>{title}</h1>
      <p>{body}</p>
      {onRetry ? (
        <Button variant="secondary" size="md" onClick={onRetry}>
          {copy.tryAgain}
        </Button>
      ) : null}
    </main>
  )
}
