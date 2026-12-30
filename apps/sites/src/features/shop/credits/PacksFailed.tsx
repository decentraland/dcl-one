import { Alert, Button } from "@dcl/one-ui";

/**
 * In place of the Credits packs when the node's couldn't be read: none is offered until they are. `onRetry` puts Try again
 * in the notice; a dialog has it among its own buttons instead.
 */
export function PacksFailed({ className, onRetry }: { className?: string; onRetry?(): void }) {
  return (
    <Alert
      tone="error"
      className={className}
      data-testid="packs-failed"
      control={
        onRetry && (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      The Credits packs couldn&apos;t be loaded.
    </Alert>
  );
}
