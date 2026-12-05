import { siteHost } from "./site";

/**
 * Signs `email` up for the newsletter; `source` names where it was asked for, this site's host unless given, and
 * `signal` gives up on it.
 */
export async function subscribeSiteNewsletter(
  email: string,
  source: string = siteHost(),
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch("/v1/newsletter", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ email, source }),
  });
  // Nothing in the answer is read, on success or failure: its body is let go either way.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new Error(`Newsletter request returned ${response.status}`);
}
