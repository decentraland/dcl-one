import type { Eip1193Provider } from "./eip1193";

export type WalletEvents = {
  onAccountsChanged?(account: string | null): void;
  onChainChanged?(): void;
  /**
   * EIP-1193 `disconnect`: the provider lost its connection, though it may keep its object and selected account.
   * `code` is the event's `ProviderRpcError` code, when it carries one.
   */
  onDisconnect?(code: number | null): void;
};

/**
 * The `disconnect` code older MetaMask sends while it reconnects on its own ("try again later"): the account and the
 * connection come back, so it is no disconnect a caller should act on.
 */
export const TRANSIENT_DISCONNECT_CODE = 1013;

/** Follows the wallet's own events; returns the unsubscribe. A wallet whose event methods throw is followed no further, and neither call throws. */
export function subscribeWallet(provider: Eip1193Provider | null, events: WalletEvents): () => void {
  if (!provider) return () => {};
  let on: Eip1193Provider["on"];
  let removeListener: Eip1193Provider["removeListener"];
  try {
    // Brave Android can throw from its injected proxy when reading an event method.
    ({ on, removeListener } = provider);
  } catch {
    console.warn("[shop/wallet] provider event methods unreadable; skipping subscription");
    return () => {};
  }
  if (typeof on !== "function" || typeof removeListener !== "function") return () => {};
  const accounts = (...args: unknown[]) => {
    const list = (args[0] as string[] | undefined) ?? [];
    events.onAccountsChanged?.(list[0]?.toLowerCase() ?? null);
  };
  const chain = () => events.onChainChanged?.();
  // Read once: the listener added is the one removed.
  const onDisconnect = events.onDisconnect;
  const disconnect = (...args: unknown[]) => {
    const code = (args[0] as { code?: unknown } | undefined)?.code;
    onDisconnect?.(typeof code === "number" ? code : null);
  };
  const listeners: [string, (...args: unknown[]) => void][] = [
    ["accountsChanged", accounts],
    ["chainChanged", chain],
  ];
  if (onDisconnect) listeners.push(["disconnect", disconnect]);
  const unsubscribe = () => {
    for (const [event, listener] of listeners) {
      try {
        removeListener.call(provider, event, listener);
      } catch {
        console.warn("[shop/wallet] provider refused to remove a listener");
      }
    }
  };
  try {
    for (const [event, listener] of listeners) on.call(provider, event, listener);
  } catch {
    console.warn("[shop/wallet] provider refused a listener; skipping subscription");
    unsubscribe();
    return () => {};
  }
  return unsubscribe;
}
