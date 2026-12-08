// Measures the link with one fixed, incompressible download, for the hosts that choose a 3D preview renderer by it
// (the creators item editor in Sites, the Shop's previews). Resource timings are no substitute: on a warm cache every
// bundle is a 304 (300 bytes on the wire) or a cache hit (0 bytes), and the small chunks a page loads are latency,
// not throughput, so a fast link reads slow. The CDN sends no Timing-Allow-Origin, so the probe's own entry has no
// response timings cross-origin either.

/** Sites serves it (routes/internal.creators-speed-probe): `PROBE_BYTES` of random bytes, never cached. */
export const PROBE_URL = "/internal/creators-speed-probe";
export const PROBE_BYTES = 512 * 1024;
export const PROBE_TIMEOUT_MS = 2_000;
const MIN_PROBE_BYTES = 30_000;

export async function measureDownlinkMbps(): Promise<number | null> {
  try {
    const response = await fetch(PROBE_URL, { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return null;
    }
    // Halved by the probe's fixed size, never by the response's Content-Length: a proxy that streams the body chunked
    // (Cloudflare does) drops it, and a compressed response states its encoded length, not the bytes read here.
    // Without the size the "second half" would start at the first chunk and time the slow start it exists to leave out.
    const total = PROBE_BYTES;
    const reader = response.body.getReader();
    let received = 0;
    let halfAt: number | null = null;
    let bytesAfterHalf = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (halfAt === null) {
        if (received >= total / 2) halfAt = performance.now();
      } else {
        bytesAfterHalf += value.byteLength;
      }
    }
    if (received < MIN_PROBE_BYTES || halfAt === null || bytesAfterHalf === 0) return null;
    const seconds = Math.max(performance.now() - halfAt, 1) / 1000;
    return (bytesAfterHalf * 8) / 1e6 / seconds;
  } catch (error) {
    return error instanceof DOMException && error.name === "TimeoutError" ? 0 : null;
  }
}
