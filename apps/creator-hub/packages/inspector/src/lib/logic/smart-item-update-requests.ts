/**
 * The "Update" click on the host's outdated smart items notice, relayed by `update_smart_items`
 * on the scene RPC server to `components/SmartItemUpdates`, which runs the update.
 */
type Listener = () => void;

const listeners = new Set<Listener>();

export function requestSmartItemUpdate(): void {
  for (const listener of [...listeners]) listener();
}

export function onSmartItemUpdateRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
