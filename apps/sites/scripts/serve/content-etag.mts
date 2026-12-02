// Content validators for the client's static files. The default validator is the file's size and
// modification time; a packaged build carries one fixed time, so two builds of a file with the
// same length would share a validator and a revalidating browser would keep the previous bytes.
// The Explorer's JS glue is such a file: only an eight-character export name changes between builds.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

type Known = { size: number; mtimeMs: number; etag: Promise<string> };
type Next = (error?: unknown) => void;

/** The file under `base` that the static handler answers `pathname` with, if it may be one. */
export function staticFile(base: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const segments = decoded.split("/").filter(Boolean);
  // The static handler refuses parent segments and skips dotfiles.
  if (segments.some((segment) => segment.startsWith("."))) return undefined;
  if (decoded.endsWith("/")) segments.push("index.html");
  return segments.length ? join(base, ...segments) : undefined;
}

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  // Weak: the same validator names the compressed and the identity representation.
  return `W/"${hash.digest("hex").slice(0, 32)}"`;
}

/**
 * Sets `ETag` from the bytes of the file the static handler mounted on `root` is about to send.
 * Mount it before that handler, which keeps a validator already set and answers conditional
 * requests against it. Each file is read once for as long as its size and time stay the same.
 */
export function contentEtag(root: string) {
  const base = resolve(root);
  const known = new Map<string, Known>();
  const etagOf = async (file: string): Promise<string | undefined> => {
    const found = await stat(file);
    if (!found.isFile()) return undefined;
    let entry = known.get(file);
    if (!entry || entry.size !== found.size || entry.mtimeMs !== found.mtimeMs) {
      entry = { size: found.size, mtimeMs: found.mtimeMs, etag: digest(file) };
      known.set(file, entry);
      entry.etag.catch(() => known.get(file) === entry && known.delete(file));
    }
    return entry.etag;
  };
  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      const file = staticFile(base, new URL(req.url ?? "/", "http://localhost").pathname);
      try {
        const etag = file && (await etagOf(file));
        if (etag) res.setHeader("ETag", etag);
      } catch {
        // No such file, or unreadable: the static handler or a route answers.
      }
    }
    next();
  };
}

/** After the static handler: a request it left to the routes must not carry a file's validator. */
export function dropEtag(_req: IncomingMessage, res: ServerResponse, next: Next) {
  res.removeHeader("ETag");
  next();
}
