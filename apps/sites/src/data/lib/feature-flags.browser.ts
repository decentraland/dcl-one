// decentraland.org's rollout flags for a page the server did not render: a client navigation into the Shop (its
// loader runs in the browser) or the native shop. The feature-flags service would tell this document's own Referer that
// every flag is off, so they come from this server's reading (/internal/feature-flags). Read once per document: a page
// the server rendered, or an earlier navigation, has already primed them. A flag hook on any other page reads them
// the same way, never from the service: it refuses this site's origin.

import { primeRemoteFlags, remoteFlagsPrimed, setRemoteFlagsRefresh } from "@dcl/one-ui/apps/shop/remote-flags";

const TIMEOUT_MS = 1_500;

let reading: Promise<void> | null = null;

/** Primes the flags unless already primed; on no answer (or a slow one) they stay off, as before any answer. */
export function primeDappsFlags(): Promise<void> {
  if (remoteFlagsPrimed()) return Promise.resolve();
  return (reading ??= read().finally(() => (reading = null)));
}

setRemoteFlagsRefresh(primeDappsFlags);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

async function read(): Promise<void> {
  const { signal, clear } = timeoutSignal(TIMEOUT_MS);
  try {
    const res = await fetch("/internal/feature-flags?variants=1", { signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    const body: unknown = await res.json();
    // Shop may have hydrated with its loader answer while this request was pending.
    if (remoteFlagsPrimed()) return;
    if (!isPlainObject(body)) return;
    // `{ flags, variants }`; a bare flags map is what a server from before the variants answers.
    if ("flags" in body && typeof body.flags !== "boolean") {
      if (!isPlainObject(body.flags)) return;
      const variants = body.variants === undefined ? {} : isPlainObject(body.variants) ? body.variants : null;
      if (!variants) return;
      primeRemoteFlags(body.flags as Record<string, boolean>, variants as Record<string, string>);
    } else {
      primeRemoteFlags(body as Record<string, boolean>);
    }
  } catch {
    // Off, as before any answer.
  } finally {
    clear();
  }
}
