import { catalystUrl, SOCIAL_PREFIX } from "@/data/lib/catalyst/bases";

/** How long the card waits for the node's image before it shows the shared one. */
export const THUMBNAIL_PROBE_MS = 1500;

/** The longest signature read below (`RIFF....WEBP`). */
const SIGNATURE_BYTES = 12;

/** The image types the node stores for a community, by their first bytes (`communities/thumbnail.rs`). */
function isImage(bytes: Uint8Array): boolean {
  const starts = (...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  return (
    starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ||
    starts(0xff, 0xd8, 0xff) ||
    starts(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) ||
    starts(0x47, 0x49, 0x46, 0x38, 0x39, 0x61) ||
    (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
  );
}

async function firstBytes(body: ReadableStream<Uint8Array>, count: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const out = new Uint8Array(count);
  let length = 0;
  try {
    while (length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      out.set(value.subarray(0, count - length), length);
      length += Math.min(value.length, count - length);
    }
  } finally {
    // The rest of the image is not needed here.
    await reader.cancel().catch(() => undefined);
  }
  return out.subarray(0, length);
}

/**
 * Whether the node holds an image for the community, asked of the node itself on every call: the
 * social API's community record does not say. True only for a 200 answer typed as an image whose
 * first bytes are one; a missing image, another answer, a failure or no answer within
 * `THUMBNAIL_PROBE_MS` is false, and the card then shows the shared image. Nothing is kept between
 * calls, so an answer never outlives the request that read the community's privacy.
 */
export async function communityHasThumbnail(id: string, signal: AbortSignal): Promise<boolean> {
  // The node the community record was read from, whatever COMMUNITIES_URL says.
  const url = `${catalystUrl()}${SOCIAL_PREFIX}/social/communities/${encodeURIComponent(id)}/raw-thumbnail.png`;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), THUMBNAIL_PROBE_MS);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      // A redirect is not a 200, so it counts as no image. Cloudflare Workers, which run the previews, reject "error".
      redirect: "manual",
      headers: { accept: "image/*" },
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    if (response.status !== 200 || !response.body || !/^image\//i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    return isImage(await firstBytes(response.body, SIGNATURE_BYTES));
  } catch {
    // Optional: a node that fails, stalls or drops the body leaves the card on the shared image.
    return false;
  } finally {
    clearTimeout(timer);
  }
}
