import type { Eip1193Provider } from "./eip1193";

export type WalletEvents = {
  onAccountsChanged?(account: string | null): void;
  onChainChanged?(): void;
  onDisconnect?(code: number | null): void;
};

/** MetaMask's older `disconnect` while it reconnects by itself: the account comes back, so callers need not act. */
export const TRANSIENT_DISCONNECT_CODE = 1013;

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
  const onDisconnect = events.onDisconnect;
  const disconnect = (...args: unknown[]) => {
    const code = (args[0] as { code?: unknown } | undefined)?.code;
    onDisconnect?.(typeof code === "number" ? code : null);
  };
  on.call(provider, "accountsChanged", accounts);
  on.call(provider, "chainChanged", chain);
  if (onDisconnect) on.call(provider, "disconnect", disconnect);
  return () => {
    removeListener.call(provider, "accountsChanged", accounts);
    removeListener.call(provider, "chainChanged", chain);
    if (onDisconnect) removeListener.call(provider, "disconnect", disconnect);
  };
}
