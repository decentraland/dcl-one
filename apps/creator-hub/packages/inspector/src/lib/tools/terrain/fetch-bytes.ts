/** A bundled file's bytes; an error page is never taken for the file. */
export async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Could not load ${url.slice(0, 80)} (HTTP ${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
