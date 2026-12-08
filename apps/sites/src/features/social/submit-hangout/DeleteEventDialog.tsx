import { Modal, Notice, useEventsCopy, Button } from "@dcl/one-ui";
import { useLayoutEffect, useRef, type MouseEvent } from "react";

export type DeleteEventError = "failed" | "session";

export default function DeleteEventDialog({ busy, error, onCancel, onConfirm }: {
  busy: boolean;
  error: DeleteEventError | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { text } = useEventsCopy();
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const deleteButton = useRef<HTMLButtonElement | null>(null);
  const wasBusy = useRef(busy);
  // Only a started delete disables Delete event; a refusal before it starts never takes focus off the dialog.
  useLayoutEffect(() => {
    if (busy) deleteButton.current?.closest("dialog")?.focus();
    else if (wasBusy.current) deleteButton.current?.focus();
    wasBusy.current = busy;
  }, [busy]);
  const confirm = (event: MouseEvent<HTMLButtonElement>) => {
    deleteButton.current = event.currentTarget;
    onConfirm();
  };
  return (
    <Modal
      title={text("Are you sure you want to delete your event?")}
      description={text("This event will be permanently removed from your events. This action can’t be undone.")}
      onClose={onCancel}
      dismissible={!busy}
      closeButton={false}
      tabIndex={-1}
      initialFocusRef={cancelButton}
      // Every action is disabled meanwhile: Tab would move focus out of the dialog to the browser.
      onKeyDown={(event) => { if (busy && event.key === "Tab") event.preventDefault(); }}
      actions={<>
        <Button ref={cancelButton} size="lg" variant="inverse" disabled={busy} onClick={onCancel}>{text("Cancel")}</Button>
        <Button size="lg" disabled={busy} aria-busy={busy || undefined} onClick={confirm}>{busy ? text("Deleting…") : text("Delete event")}</Button>
      </>}
    >
      {error && <Notice tone="error">{text(error === "session" ? "Your session changed. Sign in again to delete this event." : "We couldn't delete your event. Please try again.")}</Notice>}
    </Modal>
  );
}
