
import { catalystBase } from "@web-core/catalyst/client";
import { fetchBannedNames, type ListsTransport } from "@shop/names/api";

export function listsTransport(fetchImpl: typeof fetch = (...a) => fetch(...a)): ListsTransport {
  return async (url, init) => {
    const res = await fetchImpl(url, init);
    if (!res.ok) {
      // The unread body is released, not left holding the connection; a stream that already failed can't be,
      // and that mustn't replace the status.
      void res.body?.cancel().catch(() => {});
      return { status: res.status, body: "" };
    }
    return { status: res.status, body: await res.text() };
  };
}

export function readBannedNames(signal?: AbortSignal, { strict = false }: { strict?: boolean } = {}): Promise<string[]> {
  return fetchBannedNames({ base: catalystBase(), transport: listsTransport(), signal, strict });
}
